/**
 * Lazy-loaded monochrome SVG icon builder for sidebar navigation, utility links,
 * and project view tabs. Built purely with DOM SVG primitives so strict CSP
 * (`style-src 'self'`, no `data:` URLs) is preserved and eager shell bytes stay low.
 */

export type NavIconName =
  | "menu"
  | "home"
  | "my-tasks"
  | "inbox"
  | "trash"
  | "portfolios"
  | "audit"
  | "settings"
  | "invite"
  | "signout"
  | "search"
  | "rocket"
  | "star"
  | "projects"
  | "lock"
  | "plus"
  | "list"
  | "board"
  | "overview"
  | "timeline"
  | "calendar"
  | "dashboard"
  | "notes"
  | "messages"
  | "files"
  | "automation"
  | "dev-flow"
  | "panel-left-close"
  | "panel-left-open"
  | "sun"
  | "moon"
  | "chevron-down"
  | "share";

const SVG_NS = "http://www.w3.org/2000/svg";

const ICON_PATHS: Record<NavIconName, readonly string[]> = {
  menu: ["M2 3.5h12M2 8h12M2 12.5h12"],
  home: [
    "M2.5 7.2 8 2.5l5.5 4.7V13a1 1 0 0 1-1 1h-3V9.5h-3V14h-3a1 1 0 0 1-1-1z",
  ],
  "my-tasks": [
    "M3 3h10a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z",
    "M5.3 8.2 7.1 10l3.6-3.8",
  ],
  inbox: [
    "M2.5 9.5 4.2 3.5h7.6l1.7 6v3a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z",
    "M2.5 9.5h3.2l1 1.8h2.6l1-1.8h3.2",
  ],
  trash: [
    "M3.5 4.5h9",
    "M6 4.5V3h4v1.5",
    "M4.5 4.5l.6 8.5a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.5",
  ],
  portfolios: [
    "M2.5 4.5a1 1 0 0 1 1-1h3l1.2 1.5h4.8a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z",
    "M2.5 7h11",
  ],
  audit: [
    "M8 2.2 13 4.4v3.4c0 3.2-2.1 5.3-5 6.2-2.9-.9-5-3-5-6.2V4.4z",
    "M5.8 8.2 7.3 9.7 10.4 6.6",
  ],
  settings: [
    "M8 5.6a2.4 2.4 0 1 0 0 4.8 2.4 2.4 0 0 0 0-4.8z",
    "M8 2v1.3M8 12.7V14M3.8 3.8l.9.9M11.3 11.3l.9.9M2 8h1.3M12.7 8H14M3.8 12.2l.9-.9M11.3 4.7l.9-.9",
  ],
  invite: [
    "M6 7.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z",
    "M2.2 13.5a3.8 3.8 0 0 1 7.6 0",
    "M12.5 5.5v4M10.5 7.5h4",
  ],
  signout: [
    "M6 2.5H3.5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1H6",
    "M10 11l3-3-3-3",
    "M13 8H6",
  ],
  search: [
    "M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9z",
    "M10.5 10.5 13.5 13.5",
  ],
  rocket: [
    "M5 8c2-4 5.4-6 9-6 0 3.6-2 7-6 9L5 8Z",
    "M6 6H3L1.8 9.5 5 8M10 10v3l-3.5 1.2L8 11M4.5 11.5 2.7 13.3M10.5 5.5h.1",
  ],
  star: ["M8 1.65 10 5.7l4.45.65-3.22 3.14.76 4.43L8 11.83l-3.99 2.09.76-4.43-3.22-3.14L6 5.7z"],
  projects: ["M2.5 2.5h4.1v4.1H2.5zM9.4 2.5h4.1v4.1H9.4zM2.5 9.4h4.1v4.1H2.5zM9.4 9.4h4.1v4.1H9.4z"],
  lock: ["M4 7h8v6.5H4z", "M5.5 7V5a2.5 2.5 0 0 1 5 0v2"],
  plus: ["M8 3.2v9.6", "M3.2 8h9.6"],
  list: ["M3 4h10", "M3 8h10", "M3 12h10"],
  board: ["M2.8 3h2.8v10H2.8z", "M6.6 3h2.8v6.5H6.6z", "M10.4 3h2.8v8.5h-2.8z"],
  overview: [
    "M2.8 3h10.4v10H2.8z",
    "M5.2 6h5.6",
    "M5.2 8.5h5.6",
    "M5.2 11h3.4",
  ],
  timeline: ["M2.5 4.5h6.5", "M5.5 8h7.5", "M4 11.5h6"],
  calendar: [
    "M2.8 4h10.4v9H2.8z",
    "M5.2 2.2v2",
    "M10.8 2.2v2",
    "M2.8 7h10.4",
  ],
  dashboard: [
    "M2.8 3h4.4v4.4H2.8z",
    "M8.8 3h4.4v2.8H8.8z",
    "M8.8 7.4h4.4V13H8.8z",
    "M2.8 9h4.4v4H2.8z",
  ],
  notes: [
    "M4 2.5h6l2.5 2.5v8.5h-8.5z",
    "M9.8 2.5v2.7h2.7",
    "M5.8 8h4.4",
    "M5.8 10.5h3.2",
  ],
  messages: [
    "M2.5 3.5h11a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H6.8l-3.3 2.5v-2.5h-1a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z",
    "M5 6.5h6",
    "M5 8.8h4",
  ],
  files: [
    "M2.5 4.2a1 1 0 0 1 1-1h3l1.3 1.5h4.7a1 1 0 0 1 1 1v6.6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z",
  ],
  automation: ["M8.8 2.2 4 8.5h3.8L7.2 13.8 12 7.5H8.2z"],
  "dev-flow": [
    "M4.5 3.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z",
    "M4.5 9.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z",
    "M11.5 5.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z",
    "M4.5 6.5v3",
    "M6 11h3.5a2 2 0 0 0 2-2V8.5",
  ],
  "panel-left-close": [
    "M2.8 3h10.4v10H2.8z",
    "M6.5 3v10",
    "M10.8 6.5 9.2 8l1.6 1.5",
  ],
  "panel-left-open": [
    "M2.8 3h10.4v10H2.8z",
    "M6.5 3v10",
    "M9.2 6.5 10.8 8 9.2 9.5",
  ],
  sun: [
    "M8 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
    "M8 1.8v1.4M8 12.8v1.4M3.6 3.6l1 1M11.4 11.4l1 1M1.8 8h1.4M12.8 8h1.4M3.6 12.4l1-1M11.4 4.6l1-1",
  ],
  moon: ["M12.8 9.8A5.2 5.2 0 0 1 6.2 3.2a5.2 5.2 0 1 0 6.6 6.6z"],
  "chevron-down": ["M4.5 6.5 8 10l3.5-3.5"],
  share: [
    "M5.5 7.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4z",
    "M1.8 13a3.7 3.7 0 0 1 7.4 0",
    "M11.2 7a1.8 1.8 0 1 0 0-3.6",
    "M11.4 10.1a3 3 0 0 1 2.8 2.9",
  ],
};

/** Creates a monochrome 16px-grid SVG icon element with `aria-hidden="true"`. */
export function createNavIcon(
  name: NavIconName,
  size = 15,
): SVGSVGElement | null {
  if (typeof document === "undefined") return null;
  if (!Object.hasOwn(ICON_PATHS, name)) return null;
  const paths = ICON_PATHS[name];
  if (!Array.isArray(paths)) return null;

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", "prood-nav-icon");

  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  return svg;
}
