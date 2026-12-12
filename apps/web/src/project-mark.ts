import type { ProjectDto } from "@prood/contracts";
import type { ProjectId } from "@prood/domain";
import { el } from "./dom.js";
import { createNavIcon, type NavIconName } from "./nav-icons.js";

export function projectMark(project: Pick<ProjectDto, "color" | "icon">, sidebarId?: ProjectId) {
  const color = project.color
    ? el("span", {
        cls: "prood-project-color-dot",
        attrs: { "data-project-color": project.color, "aria-hidden": "true" },
      })
    : null;
  if (!project.icon) return color ?? createNavIcon("projects");
  // Project icons are identifiers, not display strings. Bound unknown ones to one initial.
  const name = project.icon === "folder" ? "portfolios" : project.icon;
  const icon = createNavIcon(name as NavIconName) ?? Array.from(name)[0]?.toUpperCase();
  return el(
    "span",
    {
      cls: "prood-project-icon",
      attrs: {
        "aria-hidden": "true",
        "data-project-icon": sidebarId,
        "data-project-header-icon": !sidebarId,
        title: project.icon,
      },
    },
    icon,
    color,
  );
}
