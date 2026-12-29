import type { TaskSourceLink } from "@prood/domain";
import { el } from "./dom.js";
import type { MessageKey } from "./i18n/messages.js";

export function sourceRecords(links: TaskSourceLink[] | undefined, t: (key: MessageKey) => string) {
  if (!links?.length) return null;
  const rows: HTMLElement[] = [];
  for (const link of links) {
    let url: URL;
    try { url = new URL(link.url); } catch { continue; }
    if (url.username || url.password ||
        !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "localhost"))) continue;
    const label = link.recordLabel || link.recordId;
    const status = link.appStatus === "suspended" ? t("sourceRecord.suspended")
      : link.appStatus === "deleted" ? t("sourceRecord.removed") : null;
    rows.push(el("li", { cls: "prood-source-row" },
      el("div", { cls: "prood-source-meta" },
        el("strong", { text: link.appName }),
        el("span", { text: link.purpose }),
        status && el("span", { cls: "prood-source-state", text: status }),
        link.sourceState !== "open" && el("span", { cls: "prood-source-state",
          text: t(link.sourceState === "resolved" ? "sourceRecord.resolved" : "sourceRecord.deleted") }),
      ),
      el("a", { attrs: { href: url.href, target: "_blank", rel: "noopener noreferrer",
        "aria-label": [label, url.host, t("sourceRecord.open")].join(" · ") } },
        el("bdi", { text: label }), el("bdi", { cls: "prood-source-domain", text: url.host + " ↗" })),
    ));
  }
  if (!rows.length) return null;
  return el("section", { cls: "prood-sources", attrs: { "aria-label": t("sourceRecord.heading") } },
    el("h3", { cls: "prood-view-subtitle", text: t("sourceRecord.heading") }),
    el("ul", {}, ...rows), el("small", { text: t("sourceRecord.hint") }));
}
