import type { WorkbenchViewOptions } from "./index.js";

// Never persist work content. Store personal references and view settings only.
export function personalList<T>(opts: WorkbenchViewOptions, kind: string, valid: (value: T) => boolean) {
  const key = `prood:${kind}:${opts.userId}:${opts.workspaceId}`;
  return {
    read(): T[] {
      if (!opts.userId) return [];
      if (opts.personal) return (opts.personal.read(kind) as T[]).filter(valid);
      try {
        const data = JSON.parse(localStorage.getItem(key) ?? "[]");
        return Array.isArray(data) ? data.filter(valid) : [];
      } catch { return []; }
    },
    write(values: T[]) {
      if (!opts.userId) return false;
      if (opts.personal) return opts.personal.write(kind, values);
      try { localStorage.setItem(key, JSON.stringify(values)); return true; }
      catch { return false; }
    },
  };
}

export const personalIds = (opts: WorkbenchViewOptions, kind: string) =>
  personalList<string>(opts, kind, value => typeof value === "string");
