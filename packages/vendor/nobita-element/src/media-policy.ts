import {
  safeHref,
  safeImageSrc,
  type Block,
  type DatabaseCell,
  type DatabaseColumn,
  type DatabaseData,
  type DatabaseRow,
} from '@nobita/core';

export type MediaUrlKind = 'image' | 'file' | 'avatar';

export type MediaUrlSanitizer = (url: string, kind: MediaUrlKind) => string | null;

export type MediaUrlBlockedHandler = (url: string, kind: MediaUrlKind) => void;

export function sanitizeMediaValue(
  rawUrl: string | undefined,
  kind: MediaUrlKind,
  sanitizer?: MediaUrlSanitizer,
  onBlocked?: MediaUrlBlockedHandler
): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const baseSafe = kind === 'file' ? safeHref(trimmed) : safeImageSrc(trimmed);
  if (!baseSafe) {
    onBlocked?.(trimmed, kind);
    return null;
  }
  if (!sanitizer) return baseSafe;
  const sanitized = sanitizer(baseSafe, kind);
  if (!sanitized) {
    onBlocked?.(trimmed, kind);
    return null;
  }
  return sanitized;
}

export function sanitizeDatabaseRowsMedia(
  columns: readonly DatabaseColumn[],
  rows: readonly DatabaseRow[],
  sanitizer?: MediaUrlSanitizer,
  onBlocked?: MediaUrlBlockedHandler
): DatabaseRow[] {
  if (!sanitizer) return rows as DatabaseRow[];
  const colTypeById = new Map(columns.map(col => [col.id, col.type]));
  let rowsChanged = false;
  const nextRows = rows.map(row => {
    let rowChanged = false;
    const nextCells: Record<string, DatabaseCell> = { ...row.cells };
    for (const [colId, cell] of Object.entries(row.cells)) {
      const colType = colTypeById.get(colId);
      if (colType === 'image' && cell.text) {
        const safe = sanitizeMediaValue(cell.text, 'image', sanitizer, onBlocked);
        if (safe !== cell.text) {
          rowChanged = true;
          if (safe) {
            nextCells[colId] = { ...cell, text: safe };
          } else {
            const rest = { ...cell };
            delete rest.text;
            nextCells[colId] = rest;
          }
        }
      } else if (colType === 'files' && Array.isArray(cell.files) && cell.files.length > 0) {
        let filesChanged = false;
        const filtered = cell.files.flatMap(file => {
          const safe = sanitizeMediaValue(file.url, 'file', sanitizer, onBlocked);
          if (!safe) {
            filesChanged = true;
            return [];
          }
          if (safe !== file.url) {
            filesChanged = true;
            return [{ ...file, url: safe }];
          }
          return [file];
        });
        if (filesChanged) {
          rowChanged = true;
          nextCells[colId] = { ...cell, files: filtered };
        }
      } else if (colType === 'people' && Array.isArray(cell.people) && cell.people.length > 0) {
        let peopleChanged = false;
        const sanitizedPeople = cell.people.map(person => {
          if (!person.avatarUrl) return person;
          const safe = sanitizeMediaValue(person.avatarUrl, 'avatar', sanitizer, onBlocked);
          if (safe === person.avatarUrl) return person;
          peopleChanged = true;
          if (safe) return { ...person, avatarUrl: safe };
          const copy = { ...person };
          delete copy.avatarUrl;
          return copy;
        });
        if (peopleChanged) {
          rowChanged = true;
          nextCells[colId] = { ...cell, people: sanitizedPeople };
        }
      }
    }
    if (!rowChanged) return row;
    rowsChanged = true;
    return { ...row, cells: nextCells };
  });
  return rowsChanged ? nextRows : (rows as DatabaseRow[]);
}

export function sanitizeDatabaseDataMedia(
  data: DatabaseData,
  sanitizer?: MediaUrlSanitizer,
  onBlocked?: MediaUrlBlockedHandler
): DatabaseData {
  if (!sanitizer) return data;
  const nextRows = sanitizeDatabaseRowsMedia(data.columns, data.rows, sanitizer, onBlocked);
  if (nextRows === data.rows) return data;
  return { ...data, rows: nextRows };
}

export function sanitizeBlocksMedia(
  blocks: readonly Block[],
  sanitizer?: MediaUrlSanitizer,
  onBlocked?: MediaUrlBlockedHandler
): Block[] {
  if (!sanitizer) return blocks as Block[];
  const out: Block[] = [];
  for (const block of blocks) {
    const children =
      block.children.length > 0
        ? sanitizeBlocksMedia(block.children, sanitizer, onBlocked)
        : block.children;

    if (block.type === 'image' && block.props.src) {
      const safe = sanitizeMediaValue(block.props.src, 'image', sanitizer, onBlocked);
      if (!safe) {
        // Drop pasted external image blocks that carry no child blocks so
        // external URLs never enter the editor model or trigger CSP / 422 errors.
        if (children.length === 0) {
          continue;
        }
        const props = { ...block.props };
        delete props.src;
        out.push({ ...block, props, children });
        continue;
      }
      out.push(
        safe === block.props.src && children === block.children
          ? block
          : { ...block, props: { ...block.props, src: safe }, children }
      );
      continue;
    }

    if (block.type === 'database' && block.props.database) {
      const sanitizedDb = sanitizeDatabaseDataMedia(
        block.props.database,
        sanitizer,
        onBlocked
      );
      out.push(
        sanitizedDb === block.props.database && children === block.children
          ? block
          : { ...block, props: { ...block.props, database: sanitizedDb }, children }
      );
      continue;
    }

    out.push(children === block.children ? block : { ...block, children });
  }
  return out;
}
