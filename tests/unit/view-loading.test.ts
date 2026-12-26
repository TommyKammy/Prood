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

it("preloads the workspace and at most one small static dependency", () => {
  const dist = resolve(process.cwd(), "apps/web/dist");
  const html = readFileSync(resolve(dist, "index.html"), "utf8");
  const { outputs } = JSON.parse(readFileSync(resolve(dist, "metafile.json"), "utf8"));
  const keys = [...html.matchAll(/rel="modulepreload" href="([^"]+)"/g)].map(m => "dist" + m[1]);
  expect(outputs[keys[0]!].entryPoint).toBe("src/shell-workspace.ts");
  expect(keys.length).toBeLessThanOrEqual(2);
  if (keys[1]) {
    expect(outputs[keys[1]].bytes).toBeLessThan(1024);
    expect(outputs[keys[1]].imports).toEqual([]);
  }
});
