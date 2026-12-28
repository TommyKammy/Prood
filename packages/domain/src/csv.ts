import { isValidIsoDate } from "./iso-date.js";
import { isTaskKind, isValidTaskProgress, type TaskKind } from "./task-kind.js";

export const CSV_IMPORT_MAX_BYTES = 1024 * 1024;
export const CSV_IMPORT_MAX_ROWS = 500;
export const CSV_IMPORT_MAX_CELL_LENGTH = 8000;
export const CSV_IMPORT_MAX_COLUMNS = 64;
export const CSV_IMPORT_MAX_ERRORS = 100;
export const CSV_MAX_TASK_TITLE_LENGTH = 500;

export const CSV_EXPORT_COLUMNS = [
  "issue_key",
  "title",
  "description",
  "status",
  "section",
  "task_kind",
  "progress",
  "assignee",
  "start_on",
  "due_on",
  "completed_at",
  "created_at",
] as const;

export interface CsvExportExtraColumn {
  key: string;
  header: string;
}

export interface CsvExportTaskRow {
  issueKey: string | null;
  title: string;
  description: string;
  status: string;
  section: string;
  taskKind: TaskKind;
  progress: number;
  assignee: string;
  startOn: string | null;
  dueOn: string | null;
  completedAt: string | null;
  createdAt: string;
  customFields?: Readonly<Record<string, string | number>>;
}

export interface ParsedCsvImportTaskRow {
  rowNumber: number;
  title: string;
  description: string;
  statusName: string | null;
  sectionName: string | null;
  taskKind: TaskKind;
  progress: number;
  startOn: string | null;
  dueOn: string | null;
}

export interface CsvImportRowError {
  row: number;
  field: string;
  message: string;
}

/** Excel CSV with no BOM can be Shift_JIS. A UTF-8 BOM commits to UTF-8. */
export function decodeCsvBytes(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw error;
    return new TextDecoder("shift_jis", { fatal: true }).decode(bytes);
  }
}

const FORMULA_TRIGGER_CHAR = /^[=+\-@＝＋－＠\t\r\n]/;
const LEADING_WS_CONTROL = /^[\s\u0000-\u001F]+/;

/**
 * Neutralizes spreadsheet formula injection (`SEC-08`) on raw or whitespace/control-prefixed cells.
 */
export function sanitizeCsvFormulaCell(value: string): string {
  if (!value) {
    return "";
  }
  if (FORMULA_TRIGGER_CHAR.test(value)) {
    return `'${value}`;
  }
  const stripped = value.replace(LEADING_WS_CONTROL, "");
  if (stripped && FORMULA_TRIGGER_CHAR.test(stripped)) {
    return `'${value}`;
  }
  return value;
}

/**
 * Formats one CSV field using RFC 4180 quoting after formula neutralization.
 */
export function formatCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) {
    return "";
  }
  const str =
    typeof value === "number" ? String(value) : sanitizeCsvFormulaCell(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Serializes exported task rows into RFC 4180 CSV with CRLF line endings.
 */
export function serializeTasksCsv(
  rows: readonly CsvExportTaskRow[],
  extraColumns: readonly CsvExportExtraColumn[] = [],
): string {
  const headerCells = [
    ...CSV_EXPORT_COLUMNS,
    ...extraColumns.map((col) => formatCsvCell(col.header)),
  ];
  const lines: string[] = [headerCells.join(",")];
  for (const row of rows) {
    const cells = [
      formatCsvCell(row.issueKey ?? ""),
      formatCsvCell(row.title),
      formatCsvCell(row.description),
      formatCsvCell(row.status),
      formatCsvCell(row.section),
      formatCsvCell(row.taskKind),
      formatCsvCell(row.progress),
      formatCsvCell(row.assignee),
      formatCsvCell(row.startOn ?? ""),
      formatCsvCell(row.dueOn ?? ""),
      formatCsvCell(row.completedAt ?? ""),
      formatCsvCell(row.createdAt),
    ];
    for (const col of extraColumns) {
      cells.push(formatCsvCell(row.customFields?.[col.key] ?? ""));
    }
    lines.push(cells.join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

const HEADER_ALIASES: Readonly<Record<string, string>> = {
  issue_key: "issue_key",
  issuekey: "issue_key",
  title: "title",
  description: "description",
  status: "status",
  section: "section",
  task_kind: "task_kind",
  taskkind: "task_kind",
  progress: "progress",
  assignee: "assignee",
  start_on: "start_on",
  starton: "start_on",
  due_on: "due_on",
  dueon: "due_on",
  completed_at: "completed_at",
  completedat: "completed_at",
  created_at: "created_at",
  createdat: "created_at",
};

/** Returns true when a normalized header name collides with a built-in CSV import column. */
export function isBuiltInCsvHeader(header: string): boolean {
  return Object.prototype.hasOwnProperty.call(
    HEADER_ALIASES,
    header.trim().toLowerCase(),
  );
}

function parseCsvRecordsStrict(
  text: string,
): { ok: true; records: string[][] } | { ok: false; error: CsvImportRowError } {
  const cleaned = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (!cleaned.trim()) {
    return {
      ok: false,
      error: { row: 1, field: "file", message: "CSV content is empty" },
    };
  }

  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldQuoted = false;
  let atFieldStart = true;

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (inQuotes) {
      if (ch === '"') {
        const next = cleaned[i + 1];
        if (next === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      if (field.length > CSV_IMPORT_MAX_CELL_LENGTH) {
        return {
          ok: false,
          error: {
            row: records.length + 1,
            field: `column_${row.length + 1}`,
            message: "Cell exceeds maximum length",
          },
        };
      }
      continue;
    }

    if (fieldQuoted && ch !== "," && ch !== "\r" && ch !== "\n") {
      return {
        ok: false,
        error: {
          row: records.length + 1,
          field: `column_${row.length + 1}`,
          message: "Unexpected character after closing quote",
        },
      };
    }

    if (ch === '"') {
      if (!atFieldStart) {
        return {
          ok: false,
          error: {
            row: records.length + 1,
            field: `column_${row.length + 1}`,
            message: "Unexpected quote inside unquoted field",
          },
        };
      }
      inQuotes = true;
      fieldQuoted = true;
      atFieldStart = false;
      continue;
    }

    if (ch === ",") {
      row.push(field);
      if (row.length >= CSV_IMPORT_MAX_COLUMNS) {
        return {
          ok: false,
          error: {
            row: records.length + 1,
            field: "csv",
            message: `CSV exceeds maximum of ${CSV_IMPORT_MAX_COLUMNS} columns`,
          },
        };
      }
      field = "";
      fieldQuoted = false;
      atFieldStart = true;
      continue;
    }

    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && cleaned[i + 1] === "\n") {
        i += 1;
      }
      row.push(field);
      records.push(row);
      if (records.length - 1 > CSV_IMPORT_MAX_ROWS + 1) {
        return {
          ok: false,
          error: {
            row: records.length,
            field: "file",
            message: `CSV exceeds maximum of ${CSV_IMPORT_MAX_ROWS} rows`,
          },
        };
      }
      row = [];
      field = "";
      fieldQuoted = false;
      atFieldStart = true;
      continue;
    }

    field += ch;
    atFieldStart = false;
    if (field.length > CSV_IMPORT_MAX_CELL_LENGTH) {
      return {
        ok: false,
        error: {
          row: records.length + 1,
          field: `column_${row.length + 1}`,
          message: "Cell exceeds maximum length",
        },
      };
    }
  }

  if (inQuotes) {
    return {
      ok: false,
      error: {
        row: records.length + 1,
        field: `column_${row.length + 1}`,
        message: "Unterminated quoted CSV field",
      },
    };
  }

  if (!atFieldStart || row.length > 0) {
    row.push(field);
    records.push(row);
    if (records.length - 1 > CSV_IMPORT_MAX_ROWS + 1) {
      return {
        ok: false,
        error: {
          row: records.length,
          field: "file",
          message: `CSV exceeds maximum of ${CSV_IMPORT_MAX_ROWS} rows`,
        },
      };
    }
  }

  return { ok: true, records };
}

/**
 * Strictly parses and validates task import CSV text (`SEC-12 / AC-18`).
 */
export function parseTasksCsv(
  rawText: string,
  options?: { allowedExtraHeaders?: readonly string[] },
): { ok: true; rows: ParsedCsvImportTaskRow[] } | { ok: false; errors: CsvImportRowError[] } {
  const parsed = parseCsvRecordsStrict(rawText);
  if (!parsed.ok) {
    return { ok: false, errors: [parsed.error] };
  }
  const records = parsed.records;
  if (records.length < 2) {
    return {
      ok: false,
      errors: [{ row: 1, field: "file", message: "CSV must contain a header and at least one data row" }],
    };
  }

  const rawHeaders = records[0]!;
  const canonicalHeaders: string[] = [];
  const allowedExtras = new Set(
    (options?.allowedExtraHeaders ?? []).map((h) => h.trim().toLowerCase()),
  );
  const seenHeaders = new Set<string>();
  const colIndex = new Map<string, number>();
  const errors: CsvImportRowError[] = [];
  const pushError = (err: CsvImportRowError): void => {
    if (errors.length < CSV_IMPORT_MAX_ERRORS) {
      errors.push(err);
    }
  };

  for (let col = 0; col < rawHeaders.length; col += 1) {
    const norm = rawHeaders[col]!.trim().toLowerCase();
    const mapped = HEADER_ALIASES[norm];
    if (!mapped) {
      if (norm.startsWith("cf: ") || allowedExtras.has(norm)) {
        canonicalHeaders.push(`__extra__:${col}`);
        continue;
      }
      pushError({
        row: 1,
        field: rawHeaders[col]!.trim() || `column_${col + 1}`,
        message: "Unknown CSV column header",
      });
      if (errors.length >= CSV_IMPORT_MAX_ERRORS) {
        break;
      }
      continue;
    }
    if (seenHeaders.has(mapped)) {
      pushError({
        row: 1,
        field: mapped,
        message: "Duplicate CSV column header",
      });
      if (errors.length >= CSV_IMPORT_MAX_ERRORS) {
        break;
      }
      continue;
    }
    seenHeaders.add(mapped);
    colIndex.set(mapped, col);
    canonicalHeaders.push(mapped);
  }

  if (!seenHeaders.has("title")) {
    pushError({
      row: 1,
      field: "title",
      message: "Missing required CSV column 'title'",
    });
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const rows: ParsedCsvImportTaskRow[] = [];
  let dataRowCount = 0;

  for (let r = 1; r < records.length; r += 1) {
    const cols = records[r]!;
    const rowNumber = r + 1;
    // Skip trailing single completely empty line
    if (cols.length === 1 && cols[0] === "" && r === records.length - 1) {
      continue;
    }
    dataRowCount += 1;
    if (dataRowCount > CSV_IMPORT_MAX_ROWS) {
      pushError({
        row: rowNumber,
        field: "file",
        message: `CSV exceeds maximum of ${CSV_IMPORT_MAX_ROWS} rows`,
      });
      break;
    }
    if (cols.length !== canonicalHeaders.length) {
      pushError({
        row: rowNumber,
        field: "row",
        message: `Expected ${canonicalHeaders.length} columns, got ${cols.length}`,
      });
      if (errors.length >= CSV_IMPORT_MAX_ERRORS) {
        break;
      }
      continue;
    }

    const readCol = (name: string): string => {
      const idx = colIndex.get(name);
      return idx === undefined ? "" : cols[idx]!;
    };

    const title = readCol("title").trim();
    if (!title || title.length > CSV_MAX_TASK_TITLE_LENGTH) {
      pushError({
        row: rowNumber,
        field: "title",
        message: "Title must be 1..500 characters",
      });
      if (errors.length >= CSV_IMPORT_MAX_ERRORS) {
        break;
      }
      continue;
    }

    const description = readCol("description");
    const statusRaw = readCol("status").trim();
    const sectionRaw = readCol("section").trim();
    const kindRaw = readCol("task_kind").trim();
    let taskKind: TaskKind = "task";
    if (kindRaw !== "") {
      if (!isTaskKind(kindRaw)) {
        pushError({
          row: rowNumber,
          field: "task_kind",
          message: "task_kind must be 'task' or 'milestone'",
        });
        if (errors.length >= CSV_IMPORT_MAX_ERRORS) {
          break;
        }
        continue;
      }
      taskKind = kindRaw;
    }

    const progressRaw = readCol("progress").trim();
    let progress = 0;
    if (progressRaw !== "") {
      const parsedNum = Number(progressRaw);
      if (!/^\d+$/.test(progressRaw) || !isValidTaskProgress(parsedNum)) {
        pushError({
          row: rowNumber,
          field: "progress",
          message: "progress must be an integer 0..100",
        });
        if (errors.length >= CSV_IMPORT_MAX_ERRORS) {
          break;
        }
        continue;
      }
      progress = parsedNum;
    }

    const startRaw = readCol("start_on").trim();
    const dueRaw = readCol("due_on").trim();
    const startOn = startRaw === "" ? null : startRaw;
    const dueOn = dueRaw === "" ? null : dueRaw;
    if (startOn !== null && !isValidIsoDate(startOn)) {
      errors.push({
        row: rowNumber,
        field: "start_on",
        message: "start_on must be YYYY-MM-DD",
      });
      continue;
    }
    if (dueOn !== null && !isValidIsoDate(dueOn)) {
      errors.push({
        row: rowNumber,
        field: "due_on",
        message: "due_on must be YYYY-MM-DD",
      });
      continue;
    }
    if (startOn !== null && dueOn !== null && startOn > dueOn) {
      pushError({
        row: rowNumber,
        field: "due_on",
        message: "due_on must be on or after start_on",
      });
      if (errors.length >= CSV_IMPORT_MAX_ERRORS) {
        break;
      }
      continue;
    }

    rows.push({
      rowNumber,
      title,
      description,
      statusName: statusRaw === "" ? null : statusRaw,
      sectionName: sectionRaw === "" ? null : sectionRaw,
      taskKind,
      progress,
      startOn,
      dueOn,
    });
  }

  if (rows.length === 0 && errors.length === 0) {
    errors.push({
      row: 1,
      field: "file",
      message: "CSV must contain at least one non-empty data row",
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, rows };
}
