import type { ProjectStatusDto, TaskDto } from "@prood/contracts";
import type { CustomFieldId } from "@prood/domain";

export type TimelineColor = "standard" | "status" | "none" | `cf:${CustomFieldId}`;

// CSS leaves 12 px between the bar and text for the dependency elbow.
export const labelGap = 12;
export const actionSpace = 48;

export function needsExternalLabel(milestone: boolean, width: number) {
  return milestone || width < 76;
}

export function taskName(task: TaskDto) {
  return task.issueKey ? task.issueKey + " " + task.title : task.title;
}

// The same metrics drive packing, left/right placement and the CSS width cap.
// Canvas avoids a series of DOM writes and synchronous layout reads per task.
export function externalLabels(t: (key: string, params: Record<string, string>) => string) {
  const widths = new Map<string, number>();
  let ctx: CanvasRenderingContext2D | null = null;
  function measure(text: string) {
    const cached = widths.get(text);
    if (cached !== undefined) return cached;
    if (!ctx) {
      ctx = document.createElement("canvas").getContext("2d");
      if (!ctx) return 144;
      const style = getComputedStyle(document.documentElement);
      ctx.font = "500 " + parseFloat(style.fontSize) * .75 + "px " + getComputedStyle(document.body).fontFamily;
    }
    const width = Math.ceil(ctx.measureText(text).width) + 3;
    widths.set(text, width);
    return width;
  }
  function deadline(iso: string) {
    return t("timeline.deadline", { date: Number(iso.slice(5, 7)) + "/" + Number(iso.slice(8)) });
  }
  function width(task: TaskDto, due: string | null) {
    return Math.max(Math.min(144, measure(taskName(task))), due ? measure(deadline(due)) : 0);
  }
  return { deadline, width };
}

// Statuses have a category and position but no stored color. Keep the mapping
// independent of task order and of the statuses visible after filtering.
export function statusTones(statuses: readonly ProjectStatusDto[]) {
  const tones = new Map<ProjectStatusDto["id"], string>();
  const extra = ["violet", "amber", "cyan", "rose", "indigo"];
  const first = { todo: "slate", in_progress: "blue", done: "emerald" };
  const seen = new Set<string>();
  let index = 0;
  for (const status of [...statuses].sort((a, b) => a.position - b.position)) {
    tones.set(status.id, seen.has(status.category) ? extra[index++ % extra.length]! : first[status.category]);
    seen.add(status.category);
  }
  return tones;
}
