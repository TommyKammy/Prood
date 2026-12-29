import type { SourceTag } from "@prood/domain";
import type { MessageKey } from "./i18n/messages.js";
import { el } from "./dom.js";

export function sourceTags(item: unknown): SourceTag[] {
  return (item as {sourceTags?: SourceTag[]}).sourceTags ?? [];
}

export function sourceOptions(items: readonly unknown[], value: string, t: (key: MessageKey) => string) {
  const options = new Map([["", t("origin.all")], ["linked", t("origin.linked")], ["human", t("origin.human")]]);
  for (const item of items) {
    for (const tag of sourceTags(item)) {
      options.set(tag.appId, t("origin.app") + ": " + tag.appName);
      options.set("type:" + tag.recordType, t("origin.type") + ": " + tag.recordType);
      options.set("purpose:" + tag.purpose, t("origin.purpose") + ": " + tag.purpose);
    }
  }
  if (!options.has(value)) options.set(value, value);
  return Array.from(options, ([val, text]) => el("option", {val, text}));
}

export function sourceGroup(item: unknown, axis: string, fallback: string) {
  const values = new Map<string, string>();
  for (const tag of sourceTags(item)) {
    const key = axis === "sourceApp" ? tag.appId : axis === "sourceType" ? tag.recordType : tag.purpose;
    values.set(key, axis === "sourceApp" ? tag.appName : key);
  }
  const keys = [...values.keys()].sort();
  return {key: axis + ":" + keys.join(","), label: keys.map(k => values.get(k)).join(" / ") || fallback};
}
