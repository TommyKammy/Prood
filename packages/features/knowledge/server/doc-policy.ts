import {
  createBlock,
  createDoc,
  docToJSON,
  parseDoc,
  plainText,
  type Block,
  type DatabaseCell,
  type DatabaseData,
  type DatabaseFile,
  type DatabasePerson,
  type DatabaseRow,
  type Doc,
  type InlineRun,
  type TableCell,
  type TableData,
} from "@nobita/core";
import type { NoteResolvedPageDto } from "@prood/contracts";
import {
  DEFAULT_NOTE_MAX_BYTES,
  HARD_NOTE_MAX_BYTES,
  parseAttachmentProxyPath,
  RESTRICTED_PAGE_PLACEHOLDER,
  type AttachmentId,
} from "@prood/domain";

export type NoteMediaUsageKind = "image" | "file" | "avatar";

export interface NoteMediaRefTuple {
  slotKey: string;
  usageKind: NoteMediaUsageKind;
  attachmentId: AttachmentId;
  rawUrl: string;
  /**
   * True when `DatabaseFile.id` was missing in client input and assigned
   * server-side during normalization (ADR-0004 §3.1: must be strictly validated
   * on that initial save, then retains its stable slotKey on later edits).
   */
  forceValidate: boolean;
}

export type ParseNoteDocResult =
  | {
      ok: true;
      doc: Doc;
      canonicalJson: string;
      mediaRefs: NoteMediaRefTuple[];
      searchText: string;
    }
  | {
      ok: false;
      status: 400 | 413 | 422;
      code: "VALIDATION_ERROR" | "PAYLOAD_TOO_LARGE" | "INVALID_NOTE_MEDIA_REFERENCE";
      messageKey: string;
      detail?: string;
    };

export function resolveNoteMaxBytes(configured?: number): number {
  if (configured === undefined) {
    return DEFAULT_NOTE_MAX_BYTES;
  }
  if (!Number.isSafeInteger(configured) || configured <= 0) {
    throw new RangeError("maxNoteBytes must be a positive integer");
  }
  return Math.min(configured, HARD_NOTE_MAX_BYTES);
}

export function createEmptyNoteDocJson(title: string, icon?: string | null): string {
  const doc = createDoc({
    title,
    ...(icon ? { icon } : {}),
  });
  return docToJSON(doc);
}

/**
 * Builds a canonical `@nobita/core` JSON document from plain text paragraphs.
 * Used by AI generation flows so new Nobita notes are strictly valid without
 * embedding raw markdown/HTML or unverified media references.
 */
export function createPlainTextNoteDocJson(
  title: string,
  body: string,
  icon?: string | null,
): string {
  const normalizedLines = body
    .replace(/\r\n?/g, "\n")
    .split("\n");
  const blocks =
    normalizedLines.length > 0
      ? normalizedLines.map((line) => createBlock("paragraph", { text: line }))
      : [createBlock("paragraph", { text: "" })];
  const doc = createDoc({
    title,
    ...(icon ? { icon } : {}),
    blocks,
  });
  return docToJSON(doc);
}

/**
 * Generates a unique stable `DatabaseFile.id` when client input omitted `file.id`.
 */
function defaultFileIdGenerator(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `f_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  }
  return `f_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Validates raw JSON size, parses via `@nobita/core`, assigns immutable server
 * IDs to any `DatabaseFile` missing `file.id` (ADR-0004 §3.1), enforces strict
 * same-origin attachment proxy format on ALL media references, and extracts
 * both `(slotKey, usageKind, attachmentId)` tuples and oracle-safe `searchText`.
 */
export function parseAndNormalizeNoteDoc(
  rawJson: string,
  options: {
    maxBytes?: number;
    fallbackTitle?: string;
    generateFileId?: () => string;
  } = {},
): ParseNoteDocResult {
  const maxBytes = resolveNoteMaxBytes(options.maxBytes);
  const byteLength = new TextEncoder().encode(rawJson).byteLength;
  if (byteLength > maxBytes) {
    return {
      ok: false,
      status: 413,
      code: "PAYLOAD_TOO_LARGE",
      messageKey: "error.noteTooLarge",
    };
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(rawJson);
  } catch {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      messageKey: "error.validation",
    };
  }
  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      messageKey: "error.validation",
    };
  }

  let doc: Doc;
  try {
    doc = parseDoc(parsedRaw);
  } catch {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      messageKey: "error.validation",
    };
  }

  if (options.fallbackTitle !== undefined && !doc.title.trim()) {
    doc = { ...doc, title: options.fallbackTitle };
  }

  const genFileId = options.generateFileId ?? defaultFileIdGenerator;
  const mediaRefs: NoteMediaRefTuple[] = [];
  let mediaError: string | null = null;

  function validateUrl(
    slotKey: string,
    usageKind: NoteMediaUsageKind,
    rawUrl: string,
    forceValidate = false,
  ): void {
    if (mediaError) return;
    const attachmentId = parseAttachmentProxyPath(rawUrl);
    if (!attachmentId) {
      mediaError = `Invalid media URL at ${slotKey}`;
      return;
    }
    mediaRefs.push({
      slotKey,
      usageKind,
      attachmentId,
      rawUrl,
      forceValidate,
    });
  }

  function normalizeBlocks(blocks: readonly Block[]): Block[] {
    return blocks.map((block) => {
      const children =
        block.children.length > 0 ? normalizeBlocks(block.children) : block.children;

      if (block.type === "image") {
        const src = block.props.src;
        if (typeof src === "string" && src.length > 0) {
          validateUrl(`block:${block.id}:image`, "image", src);
        }
        return children === block.children ? block : { ...block, children };
      }

      if (block.type === "database" && block.props.database) {
        const db = block.props.database;
        const colTypeById = new Map(db.columns.map((c) => [c.id, c.type]));
        let dbMutated = false;

        const nextRows: DatabaseRow[] = db.rows.map((row) => {
          let rowMutated = false;
          const nextCells: Record<string, DatabaseCell> = { ...row.cells };

          for (const [colId, cell] of Object.entries(row.cells)) {
            const colType = colTypeById.get(colId);

            // Check image column cell.text
            if (colType === "image" && typeof cell.text === "string" && cell.text.length > 0) {
              validateUrl(
                `db:${block.id}:row:${row.id}:col:${colId}:image`,
                "image",
                cell.text,
              );
            }

            // Check files column (and normalize missing file.id per ADR-0004 §3.1)
            if (Array.isArray(cell.files) && cell.files.length > 0) {
              let filesMutated = false;
              const seenFileIds = new Set<string>();
              const nextFiles: DatabaseFile[] = cell.files.map((file) => {
                const rawId = typeof file.id === "string" ? file.id.trim() : "";
                const missingOrDup = !rawId || seenFileIds.has(rawId);
                let stableId = rawId;
                if (missingOrDup) {
                  do {
                    stableId = genFileId();
                  } while (seenFileIds.has(stableId));
                  filesMutated = true;
                }
                seenFileIds.add(stableId);
                if (typeof file.url === "string" && file.url.length > 0) {
                  validateUrl(
                    `db:${block.id}:row:${row.id}:col:${colId}:file:${stableId}`,
                    "file",
                    file.url,
                    missingOrDup,
                  );
                }
                return missingOrDup ? { ...file, id: stableId } : file;
              });
              if (filesMutated) {
                rowMutated = true;
                nextCells[colId] = { ...cell, files: nextFiles };
              }
            }

            // Check people column avatarUrl
            if (Array.isArray(cell.people) && cell.people.length > 0) {
              for (const person of cell.people as readonly DatabasePerson[]) {
                if (typeof person.avatarUrl === "string" && person.avatarUrl.length > 0) {
                  validateUrl(
                    `db:${block.id}:row:${row.id}:col:${colId}:person:${person.id}:avatar`,
                    "avatar",
                    person.avatarUrl,
                  );
                }
              }
            }
          }

          if (!rowMutated) return row;
          dbMutated = true;
          return { ...row, cells: nextCells };
        });

        const nextDb: DatabaseData = dbMutated ? { ...db, rows: nextRows } : db;
        return dbMutated || children !== block.children
          ? { ...block, props: { ...block.props, database: nextDb }, children }
          : block;
      }

      return children === block.children ? block : { ...block, children };
    });
  }

  // Also scan raw unparsed input for image/media strings that `parseDoc` might
  // silently strip (e.g., `javascript:` or non-http schemes in `image` or `files`
  // or `people.avatarUrl`) so invalid external URLs NEVER slip through silently
  // when clients submit them directly to the API.
  const rawMediaError = detectDisallowedRawMediaUrls(parsedRaw);
  if (rawMediaError) {
    return {
      ok: false,
      status: 422,
      code: "INVALID_NOTE_MEDIA_REFERENCE",
      messageKey: "error.invalidNoteMediaReference",
      detail: rawMediaError,
    };
  }

  const normalizedBlocks = normalizeBlocks(doc.blocks);
  if (mediaError) {
    return {
      ok: false,
      status: 422,
      code: "INVALID_NOTE_MEDIA_REFERENCE",
      messageKey: "error.invalidNoteMediaReference",
      detail: mediaError,
    };
  }

  const normalizedDoc: Doc = { ...doc, blocks: normalizedBlocks };
  const canonicalJson = docToJSON(normalizedDoc);
  if (new TextEncoder().encode(canonicalJson).byteLength > maxBytes) {
    return {
      ok: false,
      status: 413,
      code: "PAYLOAD_TOO_LARGE",
      messageKey: "error.noteTooLarge",
    };
  }

  const searchText = extractNoteSearchText(normalizedDoc);
  return {
    ok: true,
    doc: normalizedDoc,
    canonicalJson,
    mediaRefs,
    searchText,
  };
}

/**
 * Inspects the raw JSON object before `parseDoc` strips unsafe URLs so that
 * any disallowed URL (external http(s), data:, blob:, javascript:, etc.) in
 * media fields triggers an explicit 422 `INVALID_NOTE_MEDIA_REFERENCE`.
 */
function detectDisallowedRawMediaUrls(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const blocks = Array.isArray(obj.blocks) ? obj.blocks : [];

  function walkRawBlocks(list: readonly unknown[]): string | null {
    for (const item of list) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const b = item as Record<string, unknown>;
      const props =
        b.props && typeof b.props === "object" && !Array.isArray(b.props)
          ? (b.props as Record<string, unknown>)
          : null;

      if (b.type === "image" && props && typeof props.src === "string" && props.src.trim() !== "") {
        if (!parseAttachmentProxyPath(props.src)) {
          return `Invalid image block src: ${props.src.slice(0, 80)}`;
        }
      }

      if (
        b.type === "database" &&
        props?.database &&
        typeof props.database === "object" &&
        !Array.isArray(props.database)
      ) {
        const db = props.database as Record<string, unknown>;
        const cols = Array.isArray(db.columns) ? db.columns : [];
        const colTypeById = new Map<string, string>();
        for (const col of cols) {
          if (col && typeof col === "object" && !Array.isArray(col)) {
            const c = col as Record<string, unknown>;
            if (typeof c.id === "string" && typeof c.type === "string") {
              colTypeById.set(c.id, c.type);
            }
          }
        }
        const rows = Array.isArray(db.rows) ? db.rows : [];
        for (const row of rows) {
          if (!row || typeof row !== "object" || Array.isArray(row)) continue;
          const r = row as Record<string, unknown>;
          const cells =
            r.cells && typeof r.cells === "object" && !Array.isArray(r.cells)
              ? (r.cells as Record<string, unknown>)
              : null;
          if (!cells) continue;
          for (const [colId, cellVal] of Object.entries(cells)) {
            if (!cellVal || typeof cellVal !== "object" || Array.isArray(cellVal)) continue;
            const cell = cellVal as Record<string, unknown>;
            const colType = colTypeById.get(colId);
            if (
              colType === "image" &&
              typeof cell.text === "string" &&
              cell.text.trim() !== ""
            ) {
              if (!parseAttachmentProxyPath(cell.text)) {
                return `Invalid database image cell url in column ${colId}`;
              }
            }
            if (Array.isArray(cell.files)) {
              for (const f of cell.files) {
                if (f && typeof f === "object" && !Array.isArray(f)) {
                  const url = (f as Record<string, unknown>).url;
                  if (typeof url === "string" && url.trim() !== "") {
                    if (!parseAttachmentProxyPath(url)) {
                      return `Invalid database file url in column ${colId}`;
                    }
                  }
                }
              }
            }
            if (Array.isArray(cell.people)) {
              for (const p of cell.people) {
                if (p && typeof p === "object" && !Array.isArray(p)) {
                  const avatarUrl = (p as Record<string, unknown>).avatarUrl;
                  if (typeof avatarUrl === "string" && avatarUrl.trim() !== "") {
                    if (!parseAttachmentProxyPath(avatarUrl)) {
                      return `Invalid database person avatarUrl in column ${colId}`;
                    }
                  }
                }
              }
            }
          }
        }
      }

      if (Array.isArray(b.children)) {
        const nested = walkRawBlocks(b.children);
        if (nested) return nested;
      }
    }
    return null;
  }

  return walkRawBlocks(blocks);
}

/**
 * Extracts `(slotKey, usageKind, attachmentId)` tuples from an already-persisted
 * canonical `docJson` (used as `R_prev` on update or `R_rev` on revision restore).
 */
export function extractPersistedMediaRefs(docJson: string): NoteMediaRefTuple[] {
  let doc: Doc;
  try {
    doc = parseDoc(docJson);
  } catch {
    return [];
  }
  const refs: NoteMediaRefTuple[] = [];

  function walk(blocks: readonly Block[]): void {
    for (const block of blocks) {
      if (block.type === "image" && block.props.src) {
        const attId = parseAttachmentProxyPath(block.props.src);
        if (attId) {
          refs.push({
            slotKey: `block:${block.id}:image`,
            usageKind: "image",
            attachmentId: attId,
            rawUrl: block.props.src,
            forceValidate: false,
          });
        }
      } else if (block.type === "database" && block.props.database) {
        const db = block.props.database;
        const colTypeById = new Map(db.columns.map((c) => [c.id, c.type]));
        for (const row of db.rows) {
          for (const [colId, cell] of Object.entries(row.cells)) {
            const colType = colTypeById.get(colId);
            if (colType === "image" && cell.text) {
              const attId = parseAttachmentProxyPath(cell.text);
              if (attId) {
                refs.push({
                  slotKey: `db:${block.id}:row:${row.id}:col:${colId}:image`,
                  usageKind: "image",
                  attachmentId: attId,
                  rawUrl: cell.text,
                  forceValidate: false,
                });
              }
            }
            if (Array.isArray(cell.files)) {
              for (const file of cell.files) {
                if (!file.id || !file.url) continue;
                const attId = parseAttachmentProxyPath(file.url);
                if (attId) {
                  refs.push({
                    slotKey: `db:${block.id}:row:${row.id}:col:${colId}:file:${file.id}`,
                    usageKind: "file",
                    attachmentId: attId,
                    rawUrl: file.url,
                    forceValidate: false,
                  });
                }
              }
            }
            if (Array.isArray(cell.people)) {
              for (const person of cell.people) {
                if (!person.avatarUrl) continue;
                const attId = parseAttachmentProxyPath(person.avatarUrl);
                if (attId) {
                  refs.push({
                    slotKey: `db:${block.id}:row:${row.id}:col:${colId}:person:${person.id}:avatar`,
                    usageKind: "avatar",
                    attachmentId: attId,
                    rawUrl: person.avatarUrl,
                    forceValidate: false,
                  });
                }
              }
            }
          }
        }
      }
      if (block.children.length > 0) {
        walk(block.children);
      }
    }
  }

  walk(doc.blocks);
  return refs;
}

function mediaTupleKey(ref: Pick<NoteMediaRefTuple, "slotKey" | "usageKind" | "attachmentId">): string {
  return `${ref.slotKey}\0${ref.usageKind}\0${ref.attachmentId}`;
}

/**
 * Computes `R_next \ R_baseline` per ADR-0004 §3.1.
 * Any tuple with `forceValidate === true` (e.g. missing `file.id` normalized
 * on initial save) is always returned for strict validation.
 */
export function computeNewMediaRefs(
  nextRefs: readonly NoteMediaRefTuple[],
  baselineRefs: readonly NoteMediaRefTuple[],
): NoteMediaRefTuple[] {
  const baselineKeys = new Set(baselineRefs.map(mediaTupleKey));
  return nextRefs.filter(
    (ref) => ref.forceValidate || !baselineKeys.has(mediaTupleKey(ref)),
  );
}

/**
 * Concatenates plain text from `InlineRun[]` while unconditionally skipping any
 * run carrying `marks?.page` (ADR-0004 §5.2 oracle-leak prevention).
 */
function plainTextExcludingPageRuns(runs: readonly InlineRun[]): string {
  const parts: string[] = [];
  for (const run of runs) {
    if (run.marks?.page) continue;
    if (run.text) parts.push(run.text);
  }
  return parts.join("");
}

/**
 * Extracts shared searchable plain text from a Nobita `Doc` while
 * UNCONDITIONALLY excluding (regardless of author permissions, ADR-0004 §5.2):
 * - `block.type === 'page'` (`props.pageTitle`, `props.pageId`)
 * - All `InlineRun` items with `marks?.page` across `block.text`, `TableCell.runs`,
 *   `DatabaseCell.runs`, and `DatabaseRow.page.content`
 * - Cross-page relation labels (`relations[].label` on columns with `column.relation?.pageId`)
 */
export function extractNoteSearchText(doc: Doc): string {
  const chunks: string[] = [];

  function pushText(value: string | undefined): void {
    const trimmed = value?.trim();
    if (trimmed) chunks.push(trimmed);
  }

  function walkBlocks(blocks: readonly Block[]): void {
    for (const block of blocks) {
      if (block.type === "page") {
        // ADR-0004 §5.2: Never index referenced page titles or page IDs.
        if (block.children.length > 0) walkBlocks(block.children);
        continue;
      }

      if (block.text.length > 0) {
        pushText(plainTextExcludingPageRuns(block.text));
      }

      if (block.type === "image") {
        pushText(block.props.caption);
        pushText(block.props.alt);
      }

      if (block.type === "table" && block.props.table) {
        for (const row of block.props.table.rows) {
          for (const cell of Object.values(row.cells)) {
            if (Array.isArray(cell.runs) && cell.runs.length > 0) {
              pushText(plainTextExcludingPageRuns(cell.runs));
            } else {
              pushText(cell.text);
            }
          }
        }
      }

      if (block.type === "database" && block.props.database) {
        const db = block.props.database;
        pushText(db.title);
        const colById = new Map(db.columns.map((c) => [c.id, c]));
        for (const row of db.rows) {
          for (const [colId, cell] of Object.entries(row.cells)) {
            const col = colById.get(colId);
            if (col?.type === "image") {
              // Do not index attachment proxy URLs as body prose
              continue;
            }
            if (Array.isArray(cell.runs) && cell.runs.length > 0) {
              pushText(plainTextExcludingPageRuns(cell.runs));
            } else if (cell.text) {
              pushText(cell.text);
            }
            if (Array.isArray(cell.values)) {
              for (const v of cell.values) pushText(v);
            }
            if (Array.isArray(cell.files)) {
              for (const f of cell.files) pushText(f.name);
            }
            if (Array.isArray(cell.people)) {
              for (const p of cell.people) pushText(p.label);
            }
            if (Array.isArray(cell.relations)) {
              // ADR-0004 §5.2: Cross-page relation labels are ALWAYS excluded
              // from shared search_text regardless of the author's permissions.
              const isCrossPageRelation = Boolean(col?.relation?.pageId);
              if (!isCrossPageRelation) {
                for (const rel of cell.relations) pushText(rel.label);
              }
            }
          }
          if (row.page && Array.isArray(row.page.content) && row.page.content.length > 0) {
            pushText(plainTextExcludingPageRuns(row.page.content));
          }
        }
      }

      if (block.children.length > 0) {
        walkBlocks(block.children);
      }
    }
  }

  walkBlocks(doc.blocks);
  return chunks.join("\n");
}

/**
 * Collects every referenced page/task ID across all 6 ADR-0004 §5.1 locations.
 */
export function collectReferencedPageIds(doc: Doc): string[] {
  const ids = new Set<string>();

  function collectFromRuns(runs: readonly InlineRun[] | undefined): void {
    if (!runs) return;
    for (const run of runs) {
      const pageId = run.marks?.page?.id;
      if (pageId) ids.add(pageId);
    }
  }

  function walk(blocks: readonly Block[]): void {
    for (const block of blocks) {
      collectFromRuns(block.text);
      if (block.type === "page" && block.props.pageId) {
        ids.add(block.props.pageId);
      }
      if (block.type === "table" && block.props.table) {
        for (const row of block.props.table.rows) {
          for (const cell of Object.values(row.cells)) {
            collectFromRuns(cell.runs);
          }
        }
      }
      if (block.type === "database" && block.props.database) {
        for (const col of block.props.database.columns) {
          if (col.relation?.pageId) {
            ids.add(col.relation.pageId);
          }
        }
        for (const row of block.props.database.rows) {
          for (const cell of Object.values(row.cells)) {
            collectFromRuns(cell.runs);
          }
          if (row.page) {
            collectFromRuns(row.page.content);
          }
        }
      }
      if (block.children.length > 0) {
        walk(block.children);
      }
    }
  }

  walk(doc.blocks);
  return Array.from(ids);
}

/**
 * Performs complete read-time sanitization of a Nobita `Doc` for the current
 * viewer per ADR-0004 §5.1:
 * 1. `block.text` (recursive `block.children`)
 * 2. `block.type === 'page'` (`props.pageTitle` / `props.pageIcon`)
 * 3. `TableCell`: sanitizes `runs` AND regenerates `cell.text = plainText(sanitizedRuns)`
 * 4. `DatabaseCell`: sanitizes `runs` AND regenerates `cell.text = plainText(sanitizedRuns)`
 * 5. `DatabaseRow.page.content` (`InlineRun[]`)
 * 6. Cross-page `DatabaseColumn.relation.pageId` -> masks `relations[].label` if unreadable
 */
export function sanitizeDocForViewer(
  doc: Doc,
  authorizedPages: ReadonlyMap<string, NoteResolvedPageDto>,
): Doc {
  function sanitizeRuns(runs: readonly InlineRun[]): InlineRun[] {
    let changed = false;
    const next = runs.map((run) => {
      const pageMark = run.marks?.page;
      if (!pageMark) return run;
      changed = true;
      const resolved = authorizedPages.get(pageMark.id);
      if (resolved) {
        const nextPage = {
          id: pageMark.id,
          title: resolved.title,
          ...(resolved.icon ? { icon: resolved.icon } : {}),
        };
        return {
          ...run,
          text: resolved.title,
          marks: { ...run.marks, page: nextPage },
        };
      }
      return {
        ...run,
        text: RESTRICTED_PAGE_PLACEHOLDER,
        marks: {
          ...run.marks,
          page: {
            id: pageMark.id,
            title: RESTRICTED_PAGE_PLACEHOLDER,
          },
        },
      };
    });
    return changed ? next : (runs as InlineRun[]);
  }

  function sanitizeTable(table: TableData): TableData {
    let changed = false;
    const rows = table.rows.map((row) => {
      let rowChanged = false;
      const cells: Record<string, TableCell> = { ...row.cells };
      for (const [colId, cell] of Object.entries(row.cells)) {
        if (!Array.isArray(cell.runs) || cell.runs.length === 0) continue;
        const sanitizedRuns = sanitizeRuns(cell.runs);
        const regeneratedText = plainText(sanitizedRuns);
        if (sanitizedRuns !== cell.runs || regeneratedText !== cell.text) {
          rowChanged = true;
          cells[colId] = {
            ...cell,
            runs: sanitizedRuns,
            text: regeneratedText,
          };
        }
      }
      if (!rowChanged) return row;
      changed = true;
      return { ...row, cells };
    });
    return changed ? { ...table, rows } : table;
  }

  function sanitizeDatabase(db: DatabaseData): DatabaseData {
    const colById = new Map(db.columns.map((c) => [c.id, c]));
    let changed = false;
    const rows = db.rows.map((row) => {
      let rowChanged = false;
      const cells: Record<string, DatabaseCell> = { ...row.cells };
      for (const [colId, cell] of Object.entries(row.cells)) {
        let nextCell = cell;
        let cellChanged = false;

        if (Array.isArray(cell.runs) && cell.runs.length > 0) {
          const sanitizedRuns = sanitizeRuns(cell.runs);
          const regeneratedText = plainText(sanitizedRuns);
          if (sanitizedRuns !== cell.runs || regeneratedText !== cell.text) {
            nextCell = {
              ...nextCell,
              runs: sanitizedRuns,
              text: regeneratedText,
            };
            cellChanged = true;
          }
        }

        const col = colById.get(colId);
        const relPageId = col?.relation?.pageId;
        if (
          relPageId &&
          !authorizedPages.has(relPageId) &&
          Array.isArray(nextCell.relations) &&
          nextCell.relations.length > 0
        ) {
          const maskedRelations = nextCell.relations.map((rel) => ({
            ...rel,
            label: RESTRICTED_PAGE_PLACEHOLDER,
          }));
          nextCell = { ...nextCell, relations: maskedRelations };
          cellChanged = true;
        }

        if (cellChanged) {
          rowChanged = true;
          cells[colId] = nextCell;
        }
      }

      let nextPage = row.page;
      if (row.page && Array.isArray(row.page.content) && row.page.content.length > 0) {
        const sanitizedContent = sanitizeRuns(row.page.content);
        if (sanitizedContent !== row.page.content) {
          rowChanged = true;
          nextPage = { ...row.page, content: sanitizedContent };
        }
      }

      if (!rowChanged) return row;
      changed = true;
      return {
        ...row,
        cells,
        ...(nextPage ? { page: nextPage } : {}),
      };
    });
    return changed ? { ...db, rows } : db;
  }

  function walk(blocks: readonly Block[]): Block[] {
    let listChanged = false;
    const nextBlocks = blocks.map((block) => {
      let nextBlock = block;
      const nextText = sanitizeRuns(block.text);
      if (nextText !== block.text) {
        nextBlock = { ...nextBlock, text: nextText };
      }

      if (block.type === "page") {
        const pageId = block.props.pageId ?? "";
        const resolved = pageId ? authorizedPages.get(pageId) : undefined;
        const nextProps = { ...nextBlock.props };
        if (resolved) {
          nextProps.pageTitle = resolved.title;
          if (resolved.icon) nextProps.pageIcon = resolved.icon;
          else delete nextProps.pageIcon;
        } else {
          nextProps.pageTitle = RESTRICTED_PAGE_PLACEHOLDER;
          delete nextProps.pageIcon;
        }
        nextBlock = { ...nextBlock, props: nextProps };
      }

      if (block.type === "table" && block.props.table) {
        const nextTable = sanitizeTable(block.props.table);
        if (nextTable !== block.props.table) {
          nextBlock = {
            ...nextBlock,
            props: { ...nextBlock.props, table: nextTable },
          };
        }
      }

      if (block.type === "database" && block.props.database) {
        const nextDb = sanitizeDatabase(block.props.database);
        if (nextDb !== block.props.database) {
          nextBlock = {
            ...nextBlock,
            props: { ...nextBlock.props, database: nextDb },
          };
        }
      }

      if (block.children.length > 0) {
        const nextChildren = walk(block.children);
        if (nextChildren !== block.children) {
          nextBlock = { ...nextBlock, children: nextChildren };
        }
      }

      if (nextBlock !== block) listChanged = true;
      return nextBlock;
    });

    return listChanged ? nextBlocks : (blocks as Block[]);
  }

  const nextBlocks = walk(doc.blocks);
  return nextBlocks === doc.blocks ? doc : { ...doc, blocks: nextBlocks };
}

export function sanitizeNoteDocJsonForViewer(
  docJson: string,
  authorizedPages: ReadonlyMap<string, NoteResolvedPageDto>,
): string {
  const parsed = parseDoc(docJson);
  const sanitized = sanitizeDocForViewer(parsed, authorizedPages);
  return docToJSON(sanitized);
}
