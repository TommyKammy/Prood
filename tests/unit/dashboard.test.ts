import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_DASHBOARD_WIDGETS,
  buildDashboardTaskFilterQuery,
  createDefaultDashboardLayout,
  createDefaultDashboardWidgets,
  validateDashboardLayoutWidgets,
  validateUpdateDashboardLayoutRequest,
  type DashboardWidgetLayoutDto,
} from "@prood/contracts";

function widget(
  overrides: Partial<DashboardWidgetLayoutDto> = {},
): DashboardWidgetLayoutDto {
  return {
    id: "status_chart",
    type: "status_chart",
    x: 0,
    y: 0,
    w: 6,
    h: 4,
    ...overrides,
  };
}

describe("dashboard layout schema", () => {
  it("creates a complete default layout with five whitelisted widgets", () => {
    const layout = createDefaultDashboardLayout("prj_1", "usr_1");
    expect(layout.version).toBe(1);
    expect(layout.projectId).toBe("prj_1");
    expect(layout.userId).toBe("usr_1");
    expect(layout.updatedAt).toBeNull();
    expect(layout.isDefault).toBe(true);
    expect(layout.widgets.map((entry) => entry.type)).toEqual([
      "summary_kpi",
      "status_chart",
      "due_bucket_chart",
      "completion_chart",
      "assignee_chart",
    ]);
    for (const entry of layout.widgets) {
      expect(entry.x).toBeGreaterThanOrEqual(0);
      expect(entry.x + entry.w).toBeLessThanOrEqual(12);
      expect(entry.h).toBeGreaterThanOrEqual(1);
    }
    const second = createDefaultDashboardWidgets();
    second[0]!.x = 4;
    expect(createDefaultDashboardWidgets()[0]!.x).toBe(0);
  });

  it("accepts a valid layout and preserves optional titles", () => {
    const result = validateDashboardLayoutWidgets([
      { ...widget(), title: "Status" },
      {
        id: "completion_chart",
        type: "completion_chart",
        x: 6,
        y: 0,
        w: 6,
        h: 3,
      },
    ]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.widgets).toHaveLength(2);
      expect(result.widgets[0]!.title).toBe("Status");
    }
  });

  it("rejects unknown widget types, unknown fields, and duplicate ids", () => {
    expect(
      validateDashboardLayoutWidgets([{ ...widget(), type: "heatmap" }]).ok,
    ).toBe(false);
    expect(
      validateDashboardLayoutWidgets([{ ...widget(), extra: true }]).ok,
    ).toBe(false);
    expect(validateUpdateDashboardLayoutRequest({ widgets: [], extra: 1 }).ok).toBe(
      false,
    );
    expect(
      validateDashboardLayoutWidgets([widget(), widget({ title: "duplicate" })])
        .ok,
    ).toBe(false);
  });

  it("rejects out-of-range, negative, overflowing, and non-integer coordinates", () => {
    for (const bad of [
      { x: -1 },
      { y: -1 },
      { x: 12 },
      { y: 101 },
      { w: 0 },
      { h: 13 },
      { x: 8, w: 5 },
      { x: 1.5 },
      { y: Number.NaN },
      { h: Number.POSITIVE_INFINITY },
    ]) {
      expect(validateDashboardLayoutWidgets([widget(bad)]).ok).toBe(false);
    }
    expect(
      validateDashboardLayoutWidgets([widget({ id: "Bad Id" })]).ok,
    ).toBe(false);
    const paddedTitle = validateDashboardLayoutWidgets([
      widget({ title: " padded " }),
    ]);
    expect(paddedTitle).toEqual({ ok: false, reason: "invalid_title" });
    const nonStringTitle = validateDashboardLayoutWidgets([
      widget({ title: 123 as unknown as string }),
    ]);
    expect(nonStringTitle).toEqual({ ok: false, reason: "invalid_title" });
  });

  it("rejects too many widgets and oversized serialized payloads", () => {
    const many = Array.from({ length: MAX_DASHBOARD_WIDGETS + 1 }, (_, index) =>
      widget({ id: `widget_${index}` }),
    );
    expect(validateDashboardLayoutWidgets(many).ok).toBe(false);

    const oversized = Array.from({ length: MAX_DASHBOARD_WIDGETS }, (_, index) =>
      widget({ id: `widget_${index}`, title: "x".repeat(1024) }),
    );
    const result = validateDashboardLayoutWidgets(oversized);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("too_many_bytes");
    }
  });

  it("builds the exact 15a task-list query for structured filters", () => {
    const query = buildDashboardTaskFilterQuery({
      asOfDate: "2026-12-01",
      includeSubtasks: false,
      statusIds: ["sts_1" as never],
      includeUnassigned: true,
      dueBuckets: ["overdue"],
      completion: "incomplete",
    });
    const params = new URLSearchParams(query);
    expect(params.getAll("status")).toEqual(["sts_1"]);
    expect(params.getAll("assignee")).toEqual(["unassigned"]);
    expect(params.getAll("dueBucket")).toEqual(["overdue"]);
    expect(params.getAll("completion")).toEqual(["incomplete"]);
    expect(params.getAll("includeSubtasks")).toEqual(["false"]);
    expect(params.get("asOfDate")).toBe("2026-12-01");

    const noneQuery = buildDashboardTaskFilterQuery({
      asOfDate: "2026-12-01",
      includeSubtasks: true,
      includeNoStatus: true,
    });
    const noneParams = new URLSearchParams(noneQuery);
    expect(noneParams.getAll("status")).toEqual(["none"]);
    expect(noneParams.getAll("includeSubtasks")).toEqual([]);
  });
});

describe("dashboard bundle boundaries", () => {
  it("keeps the dashboard, echarts, gridstack, and server halves out of the eager shell", () => {
    const metafilePath = resolve(process.cwd(), "apps/web/dist/metafile.json");
    expect(existsSync(metafilePath)).toBe(true);
    const metafile = JSON.parse(readFileSync(metafilePath, "utf8")) as {
      inputs: Record<string, unknown>;
      outputs: Record<
        string,
        {
          entryPoint?: string;
          imports?: Array<{ path?: string; kind?: string }>;
          inputs?: Record<string, unknown>;
        }
      >;
    };
    const outputs = metafile.outputs;
    const shellEntryKey = Object.keys(outputs).find((key) =>
      outputs[key]?.entryPoint?.endsWith("src/shell-entry.ts"),
    );
    expect(shellEntryKey).toBeDefined();
    const eagerOutputKeys = new Set<string>([shellEntryKey!]);
    const queue = [shellEntryKey!];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const imported of outputs[current]?.imports ?? []) {
        if (
          imported.kind !== "dynamic-import" &&
          imported.path &&
          !eagerOutputKeys.has(imported.path)
        ) {
          eagerOutputKeys.add(imported.path);
          queue.push(imported.path);
        }
      }
    }
    const eagerInputs = new Set<string>();
    for (const key of eagerOutputKeys) {
      for (const input of Object.keys(outputs[key]?.inputs ?? {})) {
        eagerInputs.add(input.replace(/\\/g, "/"));
      }
    }
    const isFeature = (input: string) =>
      input.includes("features/dashboard") ||
      input.includes("node_modules/.pnpm/echarts@") ||
      input.includes("node_modules/.pnpm/gridstack@");
    expect([...eagerInputs].some(isFeature)).toBe(false);
    expect(
      [...eagerInputs].some((input) =>
        input.includes("src/dashboard-view.ts"),
      ),
    ).toBe(false);

    const allInputs = new Set(Object.keys(metafile.inputs).map((input) => input.replace(/\\/g, "/")));
    for (const output of Object.values(outputs)) {
      for (const input of Object.keys(output.inputs ?? {})) {
        allInputs.add(input.replace(/\\/g, "/"));
      }
    }
    expect(
      [...allInputs].some((input) =>
        input.includes("features/dashboard/dist/browser") ||
        input.includes("features/dashboard/browser"),
      ),
    ).toBe(true);
    expect([...allInputs].some((input) => input.includes("echarts@"))).toBe(true);
    expect([...allInputs].some((input) => input.includes("gridstack@"))).toBe(true);
    expect(
      [...allInputs].some(
        (input) =>
          input.includes("features/dashboard/dist/server") ||
          input.includes("features/dashboard/server"),
      ),
    ).toBe(false);
    expect(
      [...allInputs].some((input) =>
        input.includes("apps/server/") || input.includes("packages/application/"),
      ),
    ).toBe(false);
  });
});
