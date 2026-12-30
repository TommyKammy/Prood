import { describe, expect, it } from "vitest";
import {
  computeNextOccurrenceDates,
  CSV_IMPORT_MAX_BYTES,
  CSV_IMPORT_MAX_CELL_LENGTH,
  CSV_IMPORT_MAX_COLUMNS,
  CSV_IMPORT_MAX_ERRORS,
  CSV_IMPORT_MAX_ROWS,
  decodeCsvBytes,
  formatCsvCell,
  parseTasksCsv,
  sanitizeCsvFormulaCell,
  serializeTasksCsv,
  validateTaskRecurrenceRule,
} from "@prood/domain";

describe("Stage 5A PR 36 Domain: Task Recurrence", () => {
  it("validates and normalizes recurrence rules and rejects malformed inputs", () => {
    expect(validateTaskRecurrenceRule(null)).toEqual({ ok: false });
    expect(validateTaskRecurrenceRule({ frequency: "hourly" })).toEqual({
      ok: false,
    });
    expect(
      validateTaskRecurrenceRule({ frequency: "daily", extraKey: true }),
    ).toEqual({ ok: false });
    expect(
      validateTaskRecurrenceRule({ frequency: "daily", interval: 0 }),
    ).toEqual({ ok: false });
    expect(
      validateTaskRecurrenceRule({ frequency: "daily", daysOfWeek: [1] }),
    ).toEqual({ ok: false });
    expect(
      validateTaskRecurrenceRule({ frequency: "daily", dayOfMonth: 15 }),
    ).toEqual({ ok: false });
    expect(
      validateTaskRecurrenceRule({
        frequency: "weekly",
        endMode: "until_date",
        endDate: "not-a-date",
      }),
    ).toEqual({ ok: false });
    expect(
      validateTaskRecurrenceRule({
        frequency: "monthly",
        endMode: "max_occurrences",
        maxOccurrences: 0,
      }),
    ).toEqual({ ok: false });

    const weekly = validateTaskRecurrenceRule({
      frequency: "weekly",
      interval: 2,
      daysOfWeek: [5, 1, 5, 3],
      endMode: "max_occurrences",
      maxOccurrences: 10,
      enabled: true,
    });
    expect(weekly).toEqual({
      ok: true,
      value: {
        frequency: "weekly",
        interval: 2,
        daysOfWeek: [1, 3, 5],
        dayOfMonth: null,
        endMode: "max_occurrences",
        endDate: null,
        maxOccurrences: 10,
        enabled: true,
      },
    });
  });

  it("computes next occurrence dates across daily, weekly, monthly clamping, yearly leap years, and bounds", () => {
    const daily = computeNextOccurrenceDates(
      {
        frequency: "daily",
        interval: 3,
        daysOfWeek: [],
        dayOfMonth: null,
        endMode: "never",
        endDate: null,
        maxOccurrences: null,
        enabled: true,
        occurrencesCreated: 0,
      },
      { startOn: "2026-03-01", dueOn: "2026-03-04" },
      "2026-03-02",
    );
    // Preserves 3-day duration while advancing dueOn by +3 days
    expect(daily).toEqual({ startOn: "2026-03-04", dueOn: "2026-03-07" });

    // Weekly Mon/Wed/Fri starting Monday 2026-03-02 -> same week Wednesday 2026-03-04
    const weeklySame = computeNextOccurrenceDates(
      {
        frequency: "weekly",
        interval: 1,
        daysOfWeek: [1, 3, 5],
        dayOfMonth: null,
        endMode: "never",
        endDate: null,
        maxOccurrences: null,
        enabled: true,
        occurrencesCreated: 0,
      },
      { startOn: null, dueOn: "2026-03-02" },
      "2026-03-02",
    );
    expect(weeklySame).toEqual({ startOn: null, dueOn: "2026-03-04" });

    // Weekly interval=2 starting Friday 2026-03-06 -> jumps 2 weeks to Monday 2026-03-16
    const weeklyRollover = computeNextOccurrenceDates(
      {
        frequency: "weekly",
        interval: 2,
        daysOfWeek: [1, 3, 5],
        dayOfMonth: null,
        endMode: "never",
        endDate: null,
        maxOccurrences: null,
        enabled: true,
        occurrencesCreated: 0,
      },
      { startOn: null, dueOn: "2026-03-06" },
      "2026-03-06",
    );
    expect(weeklyRollover).toEqual({ startOn: null, dueOn: "2026-03-16" });

    // Monthly clamping 31st -> Feb 28 (or Feb 29 in leap year 2024)
    const monthlyClamp = computeNextOccurrenceDates(
      {
        frequency: "monthly",
        interval: 1,
        daysOfWeek: [],
        dayOfMonth: 31,
        endMode: "never",
        endDate: null,
        maxOccurrences: null,
        enabled: true,
        occurrencesCreated: 0,
      },
      { startOn: null, dueOn: "2026-01-31" },
      "2026-01-31",
    );
    expect(monthlyClamp).toEqual({ startOn: null, dueOn: "2026-02-28" });

    // Yearly leap-day clamping 2024-02-29 -> 2025-02-28
    const yearlyClamp = computeNextOccurrenceDates(
      {
        frequency: "yearly",
        interval: 1,
        daysOfWeek: [],
        dayOfMonth: null,
        endMode: "never",
        endDate: null,
        maxOccurrences: null,
        enabled: true,
        occurrencesCreated: 0,
      },
      { startOn: null, dueOn: "2024-02-29" },
      "2024-02-29",
    );
    expect(yearlyClamp).toEqual({ startOn: null, dueOn: "2025-02-28" });

    // Enforces until_date, max_occurrences, and disabled
    expect(
      computeNextOccurrenceDates(
        {
          frequency: "daily",
          interval: 5,
          daysOfWeek: [],
          dayOfMonth: null,
          endMode: "until_date",
          endDate: "2026-03-05",
          maxOccurrences: null,
          enabled: true,
          occurrencesCreated: 0,
        },
        { startOn: null, dueOn: "2026-03-03" },
        "2026-03-03",
      ),
    ).toBeNull();

    expect(
      computeNextOccurrenceDates(
        {
          frequency: "daily",
          interval: 1,
          daysOfWeek: [],
          dayOfMonth: null,
          endMode: "max_occurrences",
          endDate: null,
          maxOccurrences: 3,
          enabled: true,
          occurrencesCreated: 3,
        },
        { startOn: null, dueOn: "2026-03-03" },
        "2026-03-03",
      ),
    ).toBeNull();

    expect(
      computeNextOccurrenceDates(
        {
          frequency: "daily",
          interval: 1,
          daysOfWeek: [],
          dayOfMonth: null,
          endMode: "never",
          endDate: null,
          maxOccurrences: null,
          enabled: false,
          occurrencesCreated: 0,
        },
        { startOn: null, dueOn: null },
        "2026-03-03",
      ),
    ).toBeNull();
  });
});

describe("Stage 5A PR 36 Domain: CSV Export Formula Defense & Strict Import Parser", () => {
  it("neutralizes spreadsheet formula payloads including whitespace/control prefixes", () => {
    expect(sanitizeCsvFormulaCell("=1+1")).toBe("'=1+1");
    expect(sanitizeCsvFormulaCell("+SUM(A1:A2)")).toBe("'+SUM(A1:A2)");
    expect(sanitizeCsvFormulaCell("-2+3")).toBe("'-2+3");
    expect(sanitizeCsvFormulaCell("@SUM(1,2)")).toBe("'@SUM(1,2)");
    expect(sanitizeCsvFormulaCell("\t=CMD()")).toBe("'\t=CMD()");
    expect(sanitizeCsvFormulaCell("   =CMD()")).toBe("'   =CMD()");
    expect(sanitizeCsvFormulaCell("\u0001+1+1")).toBe("'\u0001+1+1");
    for (const prefix of ["＝", "＋", "－", "＠", "\n"]) {
      expect(sanitizeCsvFormulaCell(prefix + "1")).toBe("'" + prefix + "1");
    }
    expect(sanitizeCsvFormulaCell("Normal title")).toBe("Normal title");

    expect(formatCsvCell('=HYPERLINK("http://evil","click")')).toBe(
      `"'=HYPERLINK(""http://evil"",""click"")"`,
    );

    const csv = serializeTasksCsv([
      {
        issueKey: "PRJ-1",
        title: "=cmd|' /C calc'!A0",
        description: "Line 1\n+LINE2",
        status: "To Do",
        section: "Backlog",
        taskKind: "task",
        progress: 25,
        assignee: "Alice",
        startOn: "2026-03-01",
        dueOn: "2026-03-05",
        completedAt: null,
        createdAt: "2026-03-01T00:00:00.000Z",
      },
    ]);
    expect(csv.startsWith("issue_key,title,description,")).toBe(true);
    expect(csv).toContain("'=cmd|' /C calc'!A0");
    expect(csv).toContain('"Line 1\n+LINE2"');
  });

  it("only accepts cf: headers registered by the target project", () => {
    const config = { allowedExtraHeaders: ["cf: Title"] };
    expect(parseTasksCsv("title,cf: title\nTask,extra", config).ok).toBe(true);
    const rejected = parseTasksCsv("title,cf: typo\nTask,private-value", config);
    expect(rejected).toMatchObject({ ok: false, errors: [{ row: 1, field: "cf: typo" }] });
    expect(JSON.stringify(rejected)).not.toContain("private-value");
  });

  it("parses valid RFC 4180 CSV and rejects unknown headers, malformed quotes, milestone/date errors, and row/cell limits", () => {
    expect(CSV_IMPORT_MAX_BYTES).toBe(1024 * 1024);

    const ok = parseTasksCsv(
      [
        "title,description,status,section,task_kind,progress,start_on,due_on",
        '"Task ""Alpha""",line 1,To Do,Triage,task,40,2026-04-01,2026-04-05',
        "Release Gate,,In Progress,,milestone,100,,2026-04-10",
      ].join("\r\n"),
    );
    expect(ok).toEqual({
      ok: true,
      rows: [
        {
          rowNumber: 2,
          title: 'Task "Alpha"',
          description: "line 1",
          statusName: "To Do",
          sectionName: "Triage",
          taskKind: "task",
          progress: 40,
          startOn: "2026-04-01",
          dueOn: "2026-04-05",
        },
        {
          rowNumber: 3,
          title: "Release Gate",
          description: "",
          statusName: "In Progress",
          sectionName: null,
          taskKind: "milestone",
          progress: 100,
          startOn: null,
          dueOn: "2026-04-10",
        },
      ],
    });

    expect(parseTasksCsv('title\n"unterminated')).toMatchObject({ ok: false });
    expect(parseTasksCsv("unknown_col\nhello")).toMatchObject({ ok: false });
    // Milestone progress allows 0..100 uniformly across domain, API, templates, and CSV
    expect(
      parseTasksCsv("title,task_kind,progress\nM1,milestone,50"),
    ).toMatchObject({
      ok: true,
      rows: [{ title: "M1", taskKind: "milestone", progress: 50 }],
    });
    expect(
      parseTasksCsv("title,task_kind,progress\nM1,milestone,101"),
    ).toMatchObject({ ok: false });
    // Exported read-only columns (issue_key, assignee, completed_at, created_at) round-trip cleanly
    const roundTripped = parseTasksCsv(
      serializeTasksCsv([
        {
          issueKey: "PRJ-7",
          title: "Round-trip Task",
          description: "Notes",
          status: "To Do",
          section: "Backlog",
          taskKind: "milestone",
          progress: 50,
          assignee: "Alice",
          startOn: "2026-04-01",
          dueOn: "2026-04-05",
          completedAt: null,
          createdAt: "2026-04-01T00:00:00.000Z",
        },
      ]),
    );
    expect(roundTripped).toMatchObject({
      ok: true,
      rows: [
        {
          rowNumber: 2,
          title: "Round-trip Task",
          description: "Notes",
          statusName: "To Do",
          sectionName: "Backlog",
          taskKind: "milestone",
          progress: 50,
          startOn: "2026-04-01",
          dueOn: "2026-04-05",
        },
      ],
    });
    // Exactly 500 rows with a trailing CRLF newline succeeds cleanly
    const maxRowsWithTrailingNewline = [
      "title",
      ...Array.from({ length: CSV_IMPORT_MAX_ROWS }, (_, i) => `Task ${i}`),
    ].join("\r\n") + "\r\n";
    const parsedMax = parseTasksCsv(maxRowsWithTrailingNewline);
    expect(parsedMax.ok).toBe(true);
    if (parsedMax.ok) {
      expect(parsedMax.rows).toHaveLength(CSV_IMPORT_MAX_ROWS);
    }
    expect(
      parseTasksCsv("title,start_on,due_on\nT1,2026-05-10,2026-05-01"),
    ).toMatchObject({ ok: false });

    const tooManyRows = [
      "title",
      ...Array.from({ length: CSV_IMPORT_MAX_ROWS + 1 }, (_, i) => `Task ${i}`),
    ].join("\n");
    expect(parseTasksCsv(tooManyRows)).toMatchObject({ ok: false });

    const tooLongCell = `title\n${"a".repeat(CSV_IMPORT_MAX_CELL_LENGTH + 1)}`;
    expect(parseTasksCsv(tooLongCell)).toMatchObject({ ok: false });

    const tooManyColsHeader = Array.from(
      { length: CSV_IMPORT_MAX_COLUMNS + 1 },
      (_, i) => `c${i}`,
    ).join(",");
    expect(parseTasksCsv(`${tooManyColsHeader}\n1`)).toEqual({
      ok: false,
      errors: [
        {
          row: 1,
          field: "csv",
          message: `CSV exceeds maximum of ${CSV_IMPORT_MAX_COLUMNS} columns`,
        },
      ],
    });

    const manyInvalidRows = [
      "title",
      ...Array.from(
        { length: CSV_IMPORT_MAX_ERRORS + 25 },
        () => "",
      ),
    ].join("\n");
    const capped = parseTasksCsv(manyInvalidRows);
    expect(capped.ok).toBe(false);
    if (!capped.ok) {
      expect(capped.errors).toHaveLength(CSV_IMPORT_MAX_ERRORS);
    }

    const overflowDate = computeNextOccurrenceDates(
      {
        frequency: "yearly",
        interval: 1,
        daysOfWeek: [],
        dayOfMonth: null,
        endMode: "never",
        endDate: null,
        maxOccurrences: null,
        enabled: true,
        occurrencesCreated: 0,
      },
      { startOn: null, dueOn: "9999-12-31" },
      "2026-01-01",
    );
    expect(overflowDate).toBeNull();
  });
});

it("reads Japanese Excel CSV and rejects malformed bytes with an explicit BOM", () => {
  expect(decodeCsvBytes(Uint8Array.of(0x93, 0xfa, 0x96, 0x7b))).toBe("日本");
  expect(decodeCsvBytes(new TextEncoder().encode("\uFEFF日本"))).toBe("日本");
  expect(() => decodeCsvBytes(Uint8Array.of(0xef, 0xbb, 0xbf, 0x93, 0xfa))).toThrow();
  expect(() => decodeCsvBytes(Uint8Array.of(0x82))).toThrow();
});
