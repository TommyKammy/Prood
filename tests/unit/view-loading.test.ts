import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

interface Output {
  entryPoint?: string;
  inputs: Record<string, unknown>;
  imports: { path: string; kind: string; external?: boolean }[];
}

it("keeps the English view catalog out of the list, detail and search static graphs", () => {
  const path = resolve(process.cwd(), "apps/web/dist/metafile.json");
  const { outputs } = JSON.parse(readFileSync(path, "utf8")) as { outputs: Record<string, Output> };
  const seen = new Set<string>();
  function visit(file: string): void {
    if (seen.has(file)) return;
    seen.add(file);
    const output = outputs[file]!;
    expect(Object.keys(output.inputs), file).not.toContain("src/i18n/views-en.ts");
    for (const edge of output.imports) {
      if (!edge.external && edge.kind !== "dynamic-import") visit(edge.path);
    }
  }
  for (const name of ["task-list", "task-pane", "search-dialog"]) {
    const entry = Object.keys(outputs).find(file => outputs[file]?.entryPoint === "src/" + name + ".ts");
    expect(entry, name).toBeDefined();
    visit(entry!);
  }
});
