import {
  findMentionSpans,
  isSafeMarkdownHref,
  parseAttachmentProxyPath,
} from "@prood/domain";

export interface RenderMarkdownOptions {
  /** Optional handler invoked when a user clicks a GFM checklist checkbox. */
  onToggleChecklist?: (lineIndex: number, checked: boolean) => void;
  /** Disable checklist checkboxes even when onToggleChecklist is provided. */
  readonly?: boolean;
  /** Optional class name added to the wrapper container. */
  className?: string;
  /**
   * Optional mention lookup used to enrich `@identifier` pills with a tooltip
   * (e.g. display name).
   */
  resolveMentionTitle?: (identifier: string) => string | undefined;
}

const MAX_BLOCKQUOTE_DEPTH = 16;
const MAX_LIST_DEPTH = 16;
const MAX_INLINE_DEPTH = 24;
const MAX_TABLE_COLUMNS = 64;
const MAX_TABLE_CELLS = 5_000;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function parseFenceOpen(
  line: string,
): { char: "`" | "~"; len: number; info: string } | null {
  const match = FENCE_OPEN_RE.exec(line);
  if (!match) return null;
  const seq = match[1]!;
  const char = seq[0] as "`" | "~";
  const info = match[2]!;
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (char === "`" && info.includes("`")) return null;
  return { char, len: seq.length, info };
}
const QUOTE_RE = /^ {0,3}>/;
const UL_ITEM_RE = /^ {0,3}[-*+][ \t]+(.*)$/;
const OL_ITEM_RE = /^ {0,3}\d+[.)][ \t]+(.*)$/;
const LIST_ITEM_PARSE_RE =
  /^([ \t]*)(?:([-*+])[ \t]+(?:\[([ xX])\][ \t]+)?|(\d+)[.)][ \t]+)(.*)$/;
const ESCAPABLE_PUNCT_RE = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;

function parseAtxHeading(line: string): { level: number; content: string } | null {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") {
    i += 1;
  }
  let level = 0;
  while (i + level < line.length && line[i + level] === "#") {
    level += 1;
  }
  if (level === 0 || level > 6) return null;
  i += level;
  if (i < line.length && line[i] !== " " && line[i] !== "\t") {
    return null;
  }
  while (i < line.length && (line[i] === " " || line[i] === "\t")) {
    i += 1;
  }
  let end = line.length;
  while (end > i && (line[end - 1] === " " || line[end - 1] === "\t")) {
    end -= 1;
  }
  // Strip optional CommonMark closing `#` sequence (trailing `#`s preceded by space/tab or alone).
  let closeStart = end;
  while (closeStart > i && line[closeStart - 1] === "#") {
    closeStart -= 1;
  }
  if (
    closeStart < end &&
    (closeStart === i || line[closeStart - 1] === " " || line[closeStart - 1] === "\t")
  ) {
    end = closeStart;
    while (end > i && (line[end - 1] === " " || line[end - 1] === "\t")) {
      end -= 1;
    }
  }
  return { level, content: line.slice(i, end) };
}

function isHorizontalRule(line: string): boolean {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") {
    i += 1;
  }
  if (i >= line.length) return false;
  const marker = line[i]!;
  if (marker !== "*" && marker !== "-" && marker !== "_") return false;
  let count = 0;
  for (; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === marker) {
      count += 1;
    } else if (ch !== " " && ch !== "\t") {
      return false;
    }
  }
  return count >= 3;
}

interface ParsedListItem {
  indent: number;
  kind: "ul" | "ol";
  checklist: boolean;
  checked: boolean;
  content: string;
}

interface ListFrame {
  indent: number;
  kind: "ul" | "ol";
  listEl: HTMLUListElement | HTMLOListElement;
  lastLi: HTMLLIElement | null;
}

function computeIndentWidth(prefix: string): number {
  let width = 0;
  for (const ch of prefix) {
    width += ch === "\t" ? 4 - (width % 4) : 1;
  }
  return width;
}

function parseListItem(line: string): ParsedListItem | null {
  if (isHorizontalRule(line)) return null;
  const match = LIST_ITEM_PARSE_RE.exec(line);
  if (!match) return null;
  const indent = computeIndentWidth(match[1] ?? "");
  const isUl = match[2] !== undefined;
  const checkState = match[3];
  return {
    indent,
    kind: isUl ? "ul" : "ol",
    checklist: isUl && checkState !== undefined,
    checked: isUl && checkState !== undefined && checkState.toLowerCase() === "x",
    content: match[5] ?? "",
  };
}

function createListElement(kind: "ul" | "ol"): HTMLUListElement | HTMLOListElement {
  if (kind === "ol") {
    const ol = document.createElement("ol");
    ol.className = "prood-md-list prood-md-ol";
    return ol;
  }
  const ul = document.createElement("ul");
  ul.className = "prood-md-list";
  return ul;
}

type TableAlignment = "left" | "center" | "right" | null;
const TABLE_ALIGN_CELL_RE = /^:?-{1,}:?$/;

function splitTableRow(line: string): string[] | null {
  if (!line.includes("|")) return null;
  let trimmed = line.trim();
  if (!trimmed) return null;

  let hasUnescapedPipe = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === "\\" && i + 1 < trimmed.length) {
      i += 1;
      continue;
    }
    if (ch === "|") {
      hasUnescapedPipe = true;
      break;
    }
  }
  if (!hasUnescapedPipe) return null;

  if (trimmed.startsWith("|")) {
    trimmed = trimmed.slice(1);
  }
  if (trimmed.endsWith("|")) {
    let slashes = 0;
    for (let k = trimmed.length - 2; k >= 0 && trimmed[k] === "\\"; k -= 1) {
      slashes += 1;
    }
    if (slashes % 2 === 0) {
      trimmed = trimmed.slice(0, -1);
    }
  }

  const cells: string[] = [];
  const failedBacktickLens = new Set<number>();
  let current = "";
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if (ch === "\\" && i + 1 < trimmed.length) {
      const next = trimmed[i + 1]!;
      if (next === "|") {
        current += "|";
      } else {
        current += ch + next;
      }
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 0;
      while (i + tickLen < trimmed.length && trimmed[i + tickLen] === "`") {
        tickLen += 1;
      }
      if (!failedBacktickLens.has(tickLen)) {
        const end = findExactInlineCodeEnd(trimmed, i, tickLen);
        if (end !== -1) {
          current += trimmed.slice(i, end + tickLen);
          i = end + tickLen;
          continue;
        }
        failedBacktickLens.add(tickLen);
      }
      current += "`".repeat(tickLen);
      i += tickLen;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableSeparatorRow(
  line: string,
  expectedCols: number,
): TableAlignment[] | null {
  if (!line.includes("|")) return null;
  const cells = splitTableRow(line);
  if (!cells || cells.length !== expectedCols) return null;
  const alignments: TableAlignment[] = [];
  for (const cell of cells) {
    const c = cell.trim();
    if (!TABLE_ALIGN_CELL_RE.test(c)) return null;
    const left = c.startsWith(":");
    const right = c.endsWith(":");
    alignments.push(left && right ? "center" : right ? "right" : left ? "left" : null);
  }
  return alignments;
}

function isTableStart(lines: string[], idx: number): boolean {
  if (idx + 1 >= lines.length) return false;
  const header = splitTableRow(lines[idx]!);
  if (!header || header.length === 0 || header.length > MAX_TABLE_COLUMNS) {
    return false;
  }
  return parseTableSeparatorRow(lines[idx + 1]!, header.length) !== null;
}

function applyTableAlignClass(cell: HTMLTableCellElement, align: TableAlignment): void {
  if (align) {
    cell.classList.add(`prood-md-align-${align}`);
  }
}

function createListItemElement(
  item: ParsedListItem,
  lineIdx: number,
  options: RenderMarkdownOptions,
): HTMLLIElement {
  const li = document.createElement("li");
  if (item.checklist) {
    li.className = item.checked ? "prood-md-check is-checked" : "prood-md-check";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "prood-md-checkbox";
    checkbox.checked = item.checked;
    checkbox.setAttribute("data-md-checklist-line", String(lineIdx));
    const interactive = Boolean(options.onToggleChecklist) && !options.readonly;
    checkbox.disabled = !interactive;
    if (interactive) {
      checkbox.addEventListener("change", () => {
        options.onToggleChecklist?.(lineIdx, checkbox.checked);
      });
    }
    const labelSpan = document.createElement("span");
    labelSpan.className = "prood-md-check-label";
    appendInlineNodes(labelSpan, item.content, options);
    li.append(checkbox, labelSpan);
  } else {
    appendInlineNodes(li, item.content, options);
  }
  return li;
}

/**
 * Pure DOM Markdown renderer safe under strict CSP (no `innerHTML`, no inline
 * `style=`, raw HTML tags rendered strictly as literal text nodes).
 *
 * Zero external dependencies so it can be used in the eager shell without
 * pulling `@nobita/*` into the initial bundle.
 */
interface RenderBudget {
  tableCells: number;
}

export function renderMarkdownToElement(
  markdown: string,
  options: RenderMarkdownOptions = {},
): HTMLElement {
  return renderMarkdownInternal(markdown, options, 0, { tableCells: 0 });
}

function renderMarkdownInternal(
  markdown: string,
  options: RenderMarkdownOptions,
  depth: number,
  budget: RenderBudget,
): HTMLElement {
  const root = document.createElement("div");
  root.className = options.className
    ? `prood-md ${options.className}`
    : "prood-md";

  const source =
    typeof markdown === "string"
      ? markdown.replace(/\r\n?/g, "\n").replace(/[\u2028\u2029]/g, "\n")
      : "";
  if (!source.trim()) {
    return root;
  }

  const lines = source.split("\n");
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Blank line
    if (/^[ \t]*$/.test(line)) {
      i += 1;
      continue;
    }

    // Fenced code block (``` or ~~~)
    const fenceOpen = parseFenceOpen(line);
    if (fenceOpen) {
      const { char: fenceChar, len: fenceLen, info } = fenceOpen;
      const lang = info.trim().split(/\s+/)[0] ?? "";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const current = lines[i]!;
        const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(current);
        if (
          closeMatch &&
          closeMatch[1]![0] === fenceChar &&
          closeMatch[1]!.length >= fenceLen
        ) {
          i += 1;
          break;
        }
        codeLines.push(current);
        i += 1;
      }
      const pre = document.createElement("pre");
      pre.className = "prood-md-pre";
      const code = document.createElement("code");
      if (lang && /^[a-zA-Z0-9_+-]+$/.test(lang)) {
        code.setAttribute("data-lang", lang);
      }
      code.textContent = codeLines.join("\n");
      pre.append(code);
      root.append(pre);
      continue;
    }

    // Horizontal rule
    if (isHorizontalRule(line)) {
      const hr = document.createElement("hr");
      hr.className = "prood-md-hr";
      root.append(hr);
      i += 1;
      continue;
    }

    // ATX Heading (# .. ### mapped to h3..h5 / styled .prood-md-h*)
    const parsedHeading = parseAtxHeading(line);
    if (parsedHeading) {
      const { content, level } = parsedHeading;
      const tag = level <= 1 ? "h3" : level === 2 ? "h4" : "h5";
      const heading = document.createElement(tag);
      heading.className = `prood-md-h prood-md-h${Math.min(level, 3)}`;
      if (content) {
        appendInlineNodes(heading, content, options);
      }
      root.append(heading);
      i += 1;
      continue;
    }

    // Blockquote (bounded recursion depth to prevent stack overflow)
    if (QUOTE_RE.test(line) && depth < MAX_BLOCKQUOTE_DEPTH) {
      const quoteLines: string[] = [];
      while (i < lines.length && QUOTE_RE.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^ {0,3}>[ \t]?/, ""));
        i += 1;
      }
      const bq = document.createElement("blockquote");
      bq.className = "prood-md-quote";
      const inner = renderMarkdownInternal(
        quoteLines.join("\n"),
        {
          readonly: true,
          resolveMentionTitle: options.resolveMentionTitle,
        },
        depth + 1,
        budget,
      );
      while (inner.firstChild) {
        bq.append(inner.firstChild);
      }
      root.append(bq);
      continue;
    }

    // Unordered, checklist, and ordered lists (with nested hierarchy)
    if (UL_ITEM_RE.test(line) || OL_ITEM_RE.test(line)) {
      const firstItem = parseListItem(line);
      if (firstItem) {
        const rootListEl = createListElement(firstItem.kind);
        const stack: ListFrame[] = [
          {
            indent: firstItem.indent,
            kind: firstItem.kind,
            listEl: rootListEl,
            lastLi: null,
          },
        ];

        while (i < lines.length) {
          const item = parseListItem(lines[i]!);
          if (!item) break;

          // Unwind deeper frames when indentation decreases.
          while (stack.length > 1 && item.indent < stack[stack.length - 1]!.indent) {
            stack.pop();
          }

          let top = stack[stack.length - 1]!;
          if (item.indent > top.indent && top.lastLi && stack.length < MAX_LIST_DEPTH) {
            const nestedEl = createListElement(item.kind);
            top.lastLi.append(nestedEl);
            top = {
              indent: item.indent,
              kind: item.kind,
              listEl: nestedEl,
              lastLi: null,
            };
            stack.push(top);
          } else if (item.kind !== top.kind) {
            if (stack.length === 1) {
              // Top-level list kind changed; let the outer loop start a new list.
              break;
            }
            stack.pop();
            const parent = stack[stack.length - 1]!;
            if (parent.lastLi && item.indent > parent.indent) {
              const siblingEl = createListElement(item.kind);
              parent.lastLi.append(siblingEl);
              top = {
                indent: item.indent,
                kind: item.kind,
                listEl: siblingEl,
                lastLi: null,
              };
              stack.push(top);
            } else {
              top = parent;
            }
          }

          if (item.checklist && top.kind === "ul") {
            top.listEl.classList.add("prood-md-checklist");
          }
          const li = createListItemElement(item, i, options);
          top.listEl.append(li);
          top.lastLi = li;
          i += 1;
        }

        root.append(rootListEl);
        continue;
      }
    }

    // GFM Pipe Table (strict-CSP DOM, alignment via classes)
    if (isTableStart(lines, i)) {
      const headerCells = splitTableRow(lines[i]!)!;
      const alignments = parseTableSeparatorRow(lines[i + 1]!, headerCells.length)!;
      const colCount = headerCells.length;
      if (budget.tableCells + colCount > MAX_TABLE_CELLS) {
        const p = document.createElement("p");
        p.className = "prood-md-p";
        appendInlineNodes(p, lines[i]!, options);
        root.append(p);
        i += 1;
        continue;
      }
      const wrap = document.createElement("div");
      wrap.className = "prood-md-table-wrap";
      const table = document.createElement("table");
      table.className = "prood-md-table";

      const thead = document.createElement("thead");
      const headRow = document.createElement("tr");
      for (let c = 0; c < colCount; c += 1) {
        const th = document.createElement("th");
        applyTableAlignClass(th, alignments[c] ?? null);
        appendInlineNodes(th, headerCells[c] ?? "", options);
        headRow.append(th);
      }
      budget.tableCells += colCount;
      thead.append(headRow);
      table.append(thead);

      i += 2;
      const tbody = document.createElement("tbody");
      while (i < lines.length) {
        const rowLine = lines[i]!;
        if (
          /^[ \t]*$/.test(rowLine) ||
          parseFenceOpen(rowLine) !== null ||
          parseAtxHeading(rowLine) !== null ||
          QUOTE_RE.test(rowLine) ||
          UL_ITEM_RE.test(rowLine) ||
          OL_ITEM_RE.test(rowLine) ||
          isHorizontalRule(rowLine) ||
          budget.tableCells + colCount > MAX_TABLE_CELLS
        ) {
          break;
        }
        const cells = splitTableRow(rowLine);
        if (!cells) break;
        const tr = document.createElement("tr");
        for (let c = 0; c < colCount; c += 1) {
          const td = document.createElement("td");
          applyTableAlignClass(td, alignments[c] ?? null);
          appendInlineNodes(td, cells[c] ?? "", options);
          tr.append(td);
        }
        budget.tableCells += colCount;
        tbody.append(tr);
        i += 1;
      }
      if (tbody.childNodes.length > 0) {
        table.append(tbody);
      }
      wrap.append(table);
      root.append(wrap);
      continue;
    }

    // Paragraph (gather consecutive non-block lines with guaranteed progress)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      !/^[ \t]*$/.test(lines[i]!) &&
      parseFenceOpen(lines[i]!) === null &&
      parseAtxHeading(lines[i]!) === null &&
      !(QUOTE_RE.test(lines[i]!) && depth < MAX_BLOCKQUOTE_DEPTH) &&
      !UL_ITEM_RE.test(lines[i]!) &&
      !OL_ITEM_RE.test(lines[i]!) &&
      !isHorizontalRule(lines[i]!) &&
      !isTableStart(lines, i)
    ) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    if (paraLines.length === 0) {
      // Defensive termination guard: consume current line as literal text.
      paraLines.push(lines[i]!);
      i += 1;
    }
    const p = document.createElement("p");
    p.className = "prood-md-p";
    paraLines.forEach((pLine, idx) => {
      if (idx > 0) {
        p.append(document.createTextNode("\n"));
      }
      appendInlineNodes(p, pLine, options);
    });
    root.append(p);
  }

  return root;
}

/** Toggles a GFM checklist line (`- [ ]` <-> `- [x]`) and returns the updated Markdown. */
export function toggleMarkdownChecklistLine(
  markdown: string,
  lineIndex: number,
  checked: boolean,
): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const target = lines[lineIndex];
  if (typeof target !== "string") {
    return markdown;
  }
  const match = /^([ \t]*[-*+][ \t]+)\[[ xX]\]([ \t]+.*)$/.exec(target);
  if (!match) {
    return markdown;
  }
  lines[lineIndex] = `${match[1]}[${checked ? "x" : " "}]${match[2]}`;
  return lines.join("\n");
}

function appendTextWithMentions(
  parent: HTMLElement,
  text: string,
  options: RenderMarkdownOptions,
): void {
  if (!text) return;
  if (!text.includes("@")) {
    parent.append(document.createTextNode(text));
    return;
  }
  const spans = findMentionSpans(text);
  if (spans.length === 0) {
    parent.append(document.createTextNode(text));
    return;
  }
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    if (span.start > cursor) {
      parent.append(document.createTextNode(text.slice(cursor, span.start)));
    }
    const raw = text.slice(span.start, span.end);
    const pill = document.createElement("span");
    pill.className = "prood-md-mention";
    pill.setAttribute("data-md-mention", span.identifier);
    pill.textContent = raw;
    const title = options.resolveMentionTitle?.(span.identifier);
    if (title) {
      pill.title = title;
    }
    parent.append(pill);
    cursor = span.end;
  }
  if (cursor < text.length) {
    parent.append(document.createTextNode(text.slice(cursor)));
  }
}

function buildMatchingPairTable(
  text: string,
  openChar: string,
  closeChar: string,
): Int32Array {
  const closeTable = new Int32Array(text.length);
  closeTable.fill(-1);
  const stack: number[] = [];
  const skipCode = openChar === "[";
  const failedBacktickLens = skipCode ? new Set<number>() : null;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i]!;
    if (c === "\\" && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (skipCode && c === "`") {
      let tickLen = 0;
      while (i + tickLen < text.length && text[i + tickLen] === "`") {
        tickLen += 1;
      }
      if (!failedBacktickLens!.has(tickLen)) {
        const end = findExactInlineCodeEnd(text, i, tickLen);
        if (end !== -1) {
          i = end + tickLen - 1;
          continue;
        }
        failedBacktickLens!.add(tickLen);
      }
      i += tickLen - 1;
      continue;
    }
    if (c === openChar) {
      stack.push(i);
    } else if (c === closeChar && stack.length > 0) {
      closeTable[stack.pop()!] = i;
    }
  }
  return closeTable;
}

function findExactInlineCodeEnd(text: string, start: number, tickLen: number): number {
  let cursor = start + tickLen;
  while (cursor < text.length) {
    const next = text.indexOf("`", cursor);
    if (next === -1) return -1;
    let runLen = 0;
    while (next + runLen < text.length && text[next + runLen] === "`") {
      runLen += 1;
    }
    if (runLen === tickLen) {
      return next;
    }
    cursor = next + runLen;
  }
  return -1;
}

function parseStrictImageDestination(
  rawInsideParens: string,
): string | null {
  const trimmed = rawInsideParens.trim();
  if (!trimmed) return null;
  let url = "";
  let rest = "";
  if (trimmed.startsWith("<")) {
    const close = trimmed.indexOf(">", 1);
    if (close === -1) return null;
    url = trimmed.slice(1, close).trim();
    rest = trimmed.slice(close + 1).trim();
  } else {
    const wsIdx = trimmed.search(/\s/);
    if (wsIdx === -1) {
      url = trimmed;
      rest = "";
    } else {
      url = trimmed.slice(0, wsIdx);
      rest = trimmed.slice(wsIdx + 1).trim();
    }
  }
  // Allow empty trailing text or a properly quoted/parenthesized title only.
  if (
    rest.length > 0 &&
    !(
      (rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2) ||
      (rest.startsWith("'") && rest.endsWith("'") && rest.length >= 2) ||
      (rest.startsWith("(") && rest.endsWith(")") && rest.length >= 2)
    )
  ) {
    return null;
  }
  return url || null;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[a-zA-Z0-9_]/.test(ch);
}

function findDelimiterClose(
  text: string,
  start: number,
  delim: string,
  wordBoundary: boolean,
  requireNonSpaceBefore = true,
): number {
  let cursor = start;
  while (cursor < text.length) {
    const ch = text[cursor]!;
    if (ch === "\\" && cursor + 1 < text.length) {
      cursor += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 0;
      while (cursor + tickLen < text.length && text[cursor + tickLen] === "`") {
        tickLen += 1;
      }
      const codeEnd = findExactInlineCodeEnd(text, cursor, tickLen);
      if (codeEnd !== -1) {
        cursor = codeEnd + tickLen;
        continue;
      }
      cursor += tickLen;
      continue;
    }
    if (text.startsWith(delim, cursor)) {
      const prev = cursor > 0 ? text[cursor - 1] : undefined;
      const next =
        cursor + delim.length < text.length ? text[cursor + delim.length] : undefined;
      if (
        (!requireNonSpaceBefore || prev !== " ") &&
        (!wordBoundary || !isWordChar(next))
      ) {
        return cursor;
      }
    }
    cursor += 1;
  }
  return -1;
}

function appendInlineNodes(
  parent: HTMLElement,
  text: string,
  options: RenderMarkdownOptions,
  depth = 0,
  inLink = false,
): void {
  if (!text) return;
  if (depth >= MAX_INLINE_DEPTH) {
    appendTextWithMentions(parent, text, options);
    return;
  }

  let bracketClose: Int32Array | null = null;
  let parenClose: Int32Array | null = null;
  const getBracketClose = (openIdx: number): number => {
    if (!bracketClose) {
      bracketClose =
        text.includes("[") && text.includes("]")
          ? buildMatchingPairTable(text, "[", "]")
          : new Int32Array(0);
    }
    return bracketClose.length > openIdx ? bracketClose[openIdx]! : -1;
  };
  const getParenClose = (openIdx: number): number => {
    if (!parenClose) {
      parenClose =
        text.includes("(") && text.includes(")")
          ? buildMatchingPairTable(text, "(", ")")
          : new Int32Array(0);
    }
    return parenClose.length > openIdx ? parenClose[openIdx]! : -1;
  };

  const failedBacktickLens = new Set<number>();
  const failedDelims = new Set<string>();
  const findDelim = (
    start: number,
    delim: string,
    wordBoundary: boolean,
    requireNonSpaceBefore: boolean,
  ): number => {
    const key = `${delim}:${wordBoundary ? 1 : 0}:${requireNonSpaceBefore ? 1 : 0}`;
    if (failedDelims.has(key)) return -1;
    const found = findDelimiterClose(text, start, delim, wordBoundary, requireNonSpaceBefore);
    if (found === -1) {
      failedDelims.add(key);
    }
    return found;
  };

  let i = 0;
  let buffer = "";

  const flush = () => {
    if (buffer) {
      appendTextWithMentions(parent, buffer, options);
      buffer = "";
    }
  };

  while (i < text.length) {
    const ch = text[i]!;

    // Backslash escape (CommonMark: ASCII punctuation only)
    if (ch === "\\" && i + 1 < text.length) {
      const next = text[i + 1]!;
      if (ESCAPABLE_PUNCT_RE.test(next)) {
        buffer += next;
        i += 2;
        continue;
      }
      buffer += ch;
      i += 1;
      continue;
    }

    // Inline code (`...`) matching exact backtick run length
    if (ch === "`") {
      let tickLen = 0;
      while (i + tickLen < text.length && text[i + tickLen] === "`") {
        tickLen += 1;
      }
      if (!failedBacktickLens.has(tickLen)) {
        const end = findExactInlineCodeEnd(text, i, tickLen);
        if (end !== -1) {
          flush();
          const code = document.createElement("code");
          code.className = "prood-md-code";
          code.textContent = text.slice(i + tickLen, end);
          parent.append(code);
          i = end + tickLen;
          continue;
        }
        failedBacktickLens.add(tickLen);
      }
      buffer += "`".repeat(tickLen);
      i += tickLen;
      continue;
    }

    // Image ![alt](url) — strictly limited to verified /api/v1/attachments/<id>
    if (ch === "!" && text[i + 1] === "[") {
      const altEnd = getBracketClose(i + 1);
      if (altEnd !== -1 && text[altEnd + 1] === "(") {
        const closeParen = getParenClose(altEnd + 1);
        if (closeParen !== -1) {
          const alt = text.slice(i + 2, altEnd);
          const urlToken = parseStrictImageDestination(
            text.slice(altEnd + 2, closeParen),
          );
          const attId = urlToken ? parseAttachmentProxyPath(urlToken) : null;
          flush();
          if (attId) {
            const img = document.createElement("img");
            img.className = "prood-md-img";
            img.src = `/api/v1/attachments/${attId}`;
            img.alt = alt;
            img.loading = "lazy";
            img.decoding = "async";
            parent.append(img);
          } else {
            // Render blocked/external/malformed image refs strictly as literal text (ADR-0004).
            parent.append(document.createTextNode(text.slice(i, closeParen + 1)));
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Link [label](url) (supports nested brackets for linked images; forbids nested <a>)
    if (ch === "[" && !inLink) {
      const labelEnd = getBracketClose(i);
      if (labelEnd !== -1 && text[labelEnd + 1] === "(") {
        const closeParen = getParenClose(labelEnd + 1);
        if (closeParen !== -1) {
          const label = text.slice(i + 1, labelEnd);
          const urlToken = parseStrictImageDestination(
            text.slice(labelEnd + 2, closeParen),
          );
          flush();
          if (urlToken && isSafeMarkdownHref(urlToken)) {
            const a = document.createElement("a");
            a.className = "prood-md-link";
            a.href = urlToken;
            if (!urlToken.startsWith("/") && !urlToken.startsWith("#")) {
              a.target = "_blank";
              a.rel = "noopener noreferrer";
            }
            appendInlineNodes(a, label, options, depth + 1, true);
            parent.append(a);
          } else {
            parent.append(document.createTextNode(text.slice(i, closeParen + 1)));
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Bold + Italic (***...***)
    if (ch === "*" && text[i + 1] === "*" && text[i + 2] === "*") {
      const end = findDelim(i + 3, "***", false, false);
      if (end !== -1 && end > i + 3) {
        flush();
        const strong = document.createElement("strong");
        const em = document.createElement("em");
        appendInlineNodes(em, text.slice(i + 3, end), options, depth + 1, inLink);
        strong.append(em);
        parent.append(strong);
        i = end + 3;
        continue;
      }
    }

    // Bold (**...**)
    if (ch === "*" && text[i + 1] === "*") {
      const end = findDelim(i + 2, "**", false, false);
      if (end !== -1 && end > i + 2) {
        flush();
        const strong = document.createElement("strong");
        appendInlineNodes(strong, text.slice(i + 2, end), options, depth + 1, inLink);
        parent.append(strong);
        i = end + 2;
        continue;
      }
    }

    // Underscore Bold (__...__) with word-boundary guard
    if (ch === "_" && text[i + 1] === "_" && !isWordChar(i > 0 ? text[i - 1] : undefined) && text[i + 2] !== " ") {
      const end = findDelim(i + 2, "__", true, true);
      if (end !== -1 && end > i + 2) {
        flush();
        const strong = document.createElement("strong");
        appendInlineNodes(strong, text.slice(i + 2, end), options, depth + 1, inLink);
        parent.append(strong);
        i = end + 2;
        continue;
      }
    }

    // Strikethrough (~~...~~)
    if (ch === "~" && text[i + 1] === "~") {
      const end = findDelim(i + 2, "~~", false, false);
      if (end !== -1 && end > i + 2) {
        flush();
        const del = document.createElement("del");
        appendInlineNodes(del, text.slice(i + 2, end), options, depth + 1, inLink);
        parent.append(del);
        i = end + 2;
        continue;
      }
    }

    // Italic (*...*)
    if (ch === "*" && text[i + 1] !== "*" && text[i + 1] !== " ") {
      const end = findDelim(i + 1, "*", false, true);
      if (end !== -1 && end > i + 1) {
        flush();
        const em = document.createElement("em");
        appendInlineNodes(em, text.slice(i + 1, end), options, depth + 1, inLink);
        parent.append(em);
        i = end + 1;
        continue;
      }
    }

    // Underscore Italic (_..._) with word-boundary guard (preserves snake_case)
    if (ch === "_" && text[i + 1] !== "_" && text[i + 1] !== " " && !isWordChar(i > 0 ? text[i - 1] : undefined)) {
      const end = findDelim(i + 1, "_", true, true);
      if (end !== -1 && end > i + 1) {
        flush();
        const em = document.createElement("em");
        appendInlineNodes(em, text.slice(i + 1, end), options, depth + 1, inLink);
        parent.append(em);
        i = end + 1;
        continue;
      }
    }

    buffer += ch;
    i += 1;
  }

  flush();
}
