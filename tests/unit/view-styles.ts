import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const src = resolve(import.meta.dirname, "../../apps/web/src");
const entry = ["views", "knowledge-lazy", "schedule-lazy", "portfolio-lazy", "board-lazy", "messages-lazy"]
  .map(name => readFileSync(resolve(src, "styles-" + name + ".css"), "utf8"))
  .join("\n");

// Keep the original token audit scoped to the extracted rules. Standalone
// sheets imported before the split have separate color policies.
export const viewStyleFiles = Array.from(
  entry.matchAll(/^@import\s+["']\.\/styles\/([^"']+\.css)["'];/gm),
  match => match[1]!,
);
export const viewStyles = [
  entry,
  ...viewStyleFiles.map(file => readFileSync(resolve(src, "styles", file), "utf8")),
].join("\n");
