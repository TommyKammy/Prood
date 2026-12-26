export type Locale = "ja" | "en";
export const limits = { ja: 1_100_000, en: 970_000 };

export interface Asset {
  path: string;
  bytes: number;
  inputs?: string[];
}

// Inspect source membership, including modules folded into shared chunks.
const deferred = /^(?:src\/(?:task-pane(?:\/.*)?|task-board|timeline-view|knowledge-view|portfolios-view|investment-view|settings-panel|search-dialog|markdown-editor)\.ts$)|(?:^|\/)@nobita\//;

export function inspectList(locale: Locale, requests: Asset[], featureCss: string[]) {
  const warnings = new Set<string>();
  const assets = new Map(requests.map(asset => [asset.path, asset]));
  let bytes = 0;
  const inputs = new Set<string>();
  for (const asset of assets.values()) {
    bytes += asset.bytes;
    if (featureCss.includes(asset.path)) warnings.add("Deferred CSS loaded: " + asset.path);
    if (asset.path.endsWith(".js") && !asset.inputs) warnings.add("Unmapped JS: " + asset.path);
    for (const source of asset.inputs ?? []) inputs.add(source);
  }
  const foreign = locale === "ja" ? "src/i18n/views-en.ts" : "src/i18n/views-ja.ts";
  const unexpected = [...inputs].filter(source => source === foreign || deferred.test(source));
  if (unexpected.length) warnings.add("Deferred JS loaded: " + unexpected.slice(0, 5).join(", "));
  for (const required of ["src/task-list.ts", "src/i18n/views-" + locale + ".ts"]) {
    if (!inputs.has(required)) warnings.add("Incomplete sample: missing " + required);
  }
  if (bytes > limits[locale]) warnings.add("JS + CSS exceeds budget by " + (bytes - limits[locale]) + " B");
  return { bytes, count: assets.size, warnings: [...warnings] };
}
