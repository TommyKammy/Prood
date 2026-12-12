import type { NoteSummaryDto } from "@prood/contracts";
import type { NoteId } from "@prood/domain";
import type { KnowledgeViewOptions } from "./index.js";

const paths = {
  search: "M17 17l4 4M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0",
  plus: "M5 12h14M12 5v14",
  back: "M20 12H4m7-7-7 7 7 7",
  arrow: "M4 12h16m-7-7 7 7-7 7",
  star: "m12 3 2.9 5.9 6.5.9-4.7 4.6 1.1 6.5-5.8-3-5.8 3 1.1-6.5-4.7-4.6 6.5-.9Z",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2",
  note: "M5 3h10l4 4v14H5zM14 3v5h5M9 12h6m-6 4h4",
  book: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14",
  layers: "m12 3 10 5-10 5L2 8Zm-10 9 10 5 10-5M2 16l10 5 10-5",
  calendar: "M3 6h18v15H3zM8 3v5m8-5v5M3 11h18M8 15h2m4 0h2",
  list: "M10 6h11m-11 6h11m-11 6h11M3 6l1 1 2-3m-3 8 1 1 2-3m-3 8 1 1 2-3",
  pen: "m15 5 4 4m-16 12 5-1L21 7l-4-4L4 16Z",
};

export function icon(name: keyof typeof paths) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", paths[name]);
  svg.append(path);
  return svg;
}

function cover(note: NoteSummaryDto) {
  const title = note.title;
  if (/会議|議事|ミーティング|meet|weekly/i.test(title)) return "calendar";
  if (/手順|チェック|todo|checklist/i.test(title)) return "list";
  if (/ガイド|入門|オンボード|オンボーディング|guide|onboard/i.test(title)) return "book";
  if (/企画|設計|計画|ロードマップ|plan|roadmap/i.test(title)) return "layers";
  if (/メモ|記録|日報|memo|journal/i.test(title)) return "pen";
  return "note";
}

// A decorative mosaic, independent of note contents or activity data.
function mosaic() {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.classList.add("prood-note-mosaic");
  svg.setAttribute("viewBox", "0 0 224 96");
  svg.setAttribute("aria-hidden", "true");
  const heights = [1, 2, 1, 2, 3, 2, 3, 3, 4, 3, 4, 5, 5, 6];
  for (const filled of [false, true]) {
    const path = document.createElementNS(ns, "path");
    let d = "";
    heights.forEach((height, x) => {
      for (let y = 0; y < 6; y++) {
        if ((y < height) === filled) {
          d += `M${16*x+5} ${16*(5-y)+2}h6q3 0 3 3v6q0 3-3 3h-6q-3 0-3-3v-6q0-3 3-3Z`;
        }
      }
    });
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

export function noteLibrary(options: KnowledgeViewOptions, open: (id: NoteId) => void) {
  const { t, locale } = options;
  const key = options.userId && `prood:notes:stars:${options.userId}:${options.workspaceId}`;
  const stars = new Set<string>();
  if (key) {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
      if (Array.isArray(saved)) for (const id of saved) if (typeof id === "string") stars.add(id);
    } catch { /* Local preferences are optional. */ }
  }
  const date = new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric" });
  const short = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" });
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
  const title = (note: NoteSummaryDto) => note.title || t("knowledge.untitledNote");
  const group = (note: NoteSummaryDto) => note.projectId
    ? options.projectName?.(note.projectId) ?? t("knowledge.scopeProject") : t("knowledge.scopeWorkspace");
  const newest = (a: NoteSummaryDto, b: NoteSummaryDto) => b.updatedAt.localeCompare(a.updatedAt);
  function node<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = "") {
    const item = document.createElement(tag);
    item.className = cls;
    if (text) item.textContent = text;
    return item;
  }
  function button(cls: string, note: NoteSummaryDto, label = "") {
    const btn = node("button", cls, label);
    btn.type = "button";
    btn.addEventListener("click", () => open(note.id));
    return btn;
  }
  const feature = node("div", "prood-note-feature");
  const pattern = mosaic();
  const aside = node("aside", "prood-note-rail");
  const sort = node("select", "prood-note-sort");
  sort.setAttribute("aria-label", t("knowledge.sort"));
  for (const name of ["updated", "created", "title"]) {
    const option = node("option", "", t("knowledge.order." + name));
    option.value = name;
    sort.append(option);
  }

  function section(name: "favorites" | "recent", items: NoteSummaryDto[]) {
    const section = node("section", "prood-note-section");
    const header = node("h3", "", t("knowledge." + name));
    header.prepend(icon(name === "favorites" ? "star" : "clock"));
    section.append(header);
    if (!items.length) section.append(node("p", "", t("knowledge.starHint")));
    for (const note of items) {
      const btn = button("prood-note-shortcut", note);
      btn.append(icon("note"), node("span", "", title(note)));
      if (name === "recent") btn.append(node("time", "", short.format(new Date(note.updatedAt))));
      btn.title = title(note);
      section.append(btn);
    }
    return section;
  }

  function render(host: HTMLElement, notes: NoteSummaryDto[], active: NoteId | undefined, searching: boolean) {
    const focus = document.activeElement;
    const focused = focus instanceof HTMLElement && host.contains(focus) ? focus : null;
    // Preserve the API's title-first match rank when searching.
    const items = searching ? [...notes] : [...notes].sort(newest);
    const latest = items[0];
    feature.hidden = !!active || searching || !latest;
    aside.hidden = !!active || searching || !latest;
    sort.hidden = !!active || searching || !latest;
    feature.replaceChildren();
    aside.replaceChildren();
    host.replaceChildren();
    if (!latest) {
      const empty = node("div", "prood-note-empty");
      empty.dataset.knowledgeEmpty = "true";
      if (!active && !searching) {
        empty.classList.add("prood-note-feature");
        const copy = node("div", "prood-note-feature-copy");
        copy.append(icon("book"), node("h2", "", t("knowledge.emptyList")),
          node("p", "", t(options.canWrite ? "knowledge.createHint" : "knowledge.scopeHint")));
        empty.append(copy, pattern);
      } else {
        empty.append(icon(searching ? "search" : "book"), node("strong", "",
          t(searching ? "knowledge.noMatches" : "knowledge.emptyList")));
        if (!active) empty.append(node("p", "", t("knowledge.searchHint")));
      }
      host.append(empty);
      return;
    }
    if (!feature.hidden) {
      const copy = node("div", "prood-note-feature-copy");
      const jump = button("prood-btn-primary", latest, t("knowledge.open"));
      jump.append(icon("arrow"));
      copy.append(node("span", "", t("knowledge.latest")), node("h2", "", title(latest)),
        node("p", "", group(latest) + " · " + date.format(new Date(latest.updatedAt)) + " · v" + latest.version), jump);
      feature.append(copy, pattern);
      aside.append(section("favorites", items.filter(item => stars.has(item.id))),
        section("recent", items.slice(0, 5)));
    }
    if (!searching && sort.value === "title") items.sort((a, b) => collator.compare(title(a), title(b)));
    if (!searching && sort.value === "created") items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const list = node("ul", "prood-knowledge-note-items");
    for (const item of items) {
      const li = node("li", "prood-note-item");
      const btn = button("prood-knowledge-note-btn", item);
      btn.dataset.knowledgeNoteId = item.id;
      btn.title = title(item);
      const kind = cover(item);
      li.dataset.cover = kind;
      const art = node("span", "prood-note-cover");
      art.setAttribute("aria-hidden", "true");
      art.append(item.icon || icon(kind));
      const meta = node("span", "prood-note-meta");
      meta.append(node("time", "", date.format(new Date(item.updatedAt))), node("span", "", "v" + item.version));
      btn.append(art);
      if (!active) btn.append(node("span", "prood-note-group", group(item)));
      btn.append(node("span", "prood-knowledge-note-title", title(item)));
      if (!active && searching && "snippet" in item && typeof item.snippet === "string" && item.snippet !== item.title) {
        btn.append(node("span", "prood-note-snippet", item.snippet));
      }
      btn.append(meta);
      if (item.id === active) {
        btn.classList.add("is-active");
        btn.setAttribute("aria-current", "page");
      }
      li.append(btn);
      if (!active) {
        const star = node("button", "prood-note-star");
        star.type = "button";
        star.dataset.noteStar = item.id;
        star.setAttribute("aria-pressed", String(stars.has(item.id)));
        star.title = t("knowledge.favorite") + " · " + title(item);
        star.setAttribute("aria-label", star.title);
        star.append(icon("star"));
        star.addEventListener("click", () => {
          if (!stars.delete(item.id)) stars.add(item.id);
          if (key) {
            try { localStorage.setItem(key, JSON.stringify([...stars])); } catch { /* Session only. */ }
          }
          star.setAttribute("aria-pressed", String(stars.has(item.id)));
          if (!aside.hidden) aside.firstElementChild?.replaceWith(section("favorites", items.filter(n => stars.has(n.id))));
        });
        li.append(star);
      }
      list.append(li);
    }
    host.append(list);
    const attr = focused?.dataset.noteStar ? "data-note-star" : "data-knowledge-note-id";
    const id = focused?.getAttribute(attr);
    if (id) host.querySelector<HTMLElement>(`[${attr}="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
  }
  return { feature, aside, sort, render };
}
