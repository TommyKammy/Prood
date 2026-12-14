import type { PersonalList, PersonalListsResponse } from "@prood/contracts";
import { apiRequest } from "../api.js";
import { el } from "../dom.js";
import type { I18nInstance } from "../i18n/messages.js";

const legacy = ["search", "my-views", "my-order", "inbox-saved"];
const kinds = [...legacy, "sections", "home", "pf-pin", "pf-views", "pf-drafts"];
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function read(key: string, tab = false) {
  try { return JSON.parse((tab ? sessionStorage : localStorage).getItem(key) ?? "null"); }
  catch { return null; }
}

function store(key: string, data: unknown, tab = false) {
  try {
    const storage = tab ? sessionStorage : localStorage;
    if (data === null) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(data));
  } catch { /* In-memory changes can still be synchronized. */ }
}

// One independent revision per list. Never infer a deletion by merging two
// complete snapshots. Only unversioned, pre-migration data is merged once.
export class PersonalSync {
  private lists = new Map<string, PersonalList>();
  private pending = new Set<string>();
  private conflicts = new Map<string, PersonalList>();
  private running = new Set<string>();
  private offline = false;
  private refreshNeeded = false;
  private fetching?: Promise<void>;
  private closed = false;
  private readonly url: string;
  private readonly banner = el("div", { cls: "prood-personal-sync", attrs: { role: "status", hidden: true } });

  constructor(readonly user: string, readonly workspace: string, private i18n: I18nInstance,
    private changed: () => void) {
    this.url = "/api/v1/workspaces/" + workspace + "/me/personal-lists";
    for (const kind of kinds) {
      const key = this.key(kind);
      const draft = read(key + ":draft", true);
      const cached = draft ?? read(key);
      const items = cached?.items ?? (legacy.includes(kind) ? read(this.legacyKey(kind)) : null);
      this.lists.set(kind, { kind, revision: cached?.revision ?? 0, items: Array.isArray(items) ? items : [] });
      if (draft) this.pending.add(kind);
    }
  }

  private legacyKey(kind: string) { return "prood:" + kind + ":" + this.user + ":" + this.workspace; }
  private key(kind: string) { return this.legacyKey(kind) + ":sync"; }
  get element() { return this.banner; }
  get unsynced() { return this.pending.size > 0 && (this.offline || this.conflicts.size > 0); }
  destroy() { this.closed = true; }
  read(kind: string): unknown[] { return this.lists.get(kind)?.items ?? []; }

  write(kind: string, items: unknown[]) {
    const list = this.lists.get(kind);
    if (!list || this.closed) return false;
    this.lists.set(kind, { ...list, items });
    this.pending.add(kind);
    store(this.key(kind) + ":draft", this.lists.get(kind), true);
    void this.send(kind);
    return true;
  }

  private accept(list: PersonalList) {
    const { kind } = list;
    this.lists.set(kind, list);
    this.pending.delete(kind);
    this.conflicts.delete(kind);
    store(this.key(kind), list);
    store(this.key(kind) + ":draft", null, true);
    if (legacy.includes(kind)) store(this.legacyKey(kind), null);
  }

  refresh(): Promise<void> {
    if (this.fetching) return this.fetching;
    if (this.closed) return Promise.resolve();
    if (this.running.size) { this.refreshNeeded = true; return Promise.resolve(); }
    this.refreshNeeded = false;
    this.fetching = this.pull().finally(() => {
      this.fetching = undefined;
      for (const kind of this.pending) void this.send(kind);
      this.paint();
    });
    return this.fetching;
  }

  private async pull() {
    const response = await apiRequest<PersonalListsResponse>(this.url);
    if (this.closed) return;
    this.offline = !response.ok || response.data.userId !== this.user ||
      response.data.workspaceId !== this.workspace || !Array.isArray(response.data.lists);
    if (this.offline || !response.ok) return;
    let redraw = false;
    for (const kind of kinds) {
      const current = this.lists.get(kind)!;
      const remote = response.data.lists!.find(row => row.kind === kind) ?? { kind, revision: 0, items: [] };
      if (same(current.items, remote.items)) { this.accept(remote); continue; }
      if (this.pending.has(kind)) {
        if (remote.revision !== current.revision) this.conflicts.set(kind, remote);
        continue;
      }
      if (legacy.includes(kind) && !read(this.key(kind)) && current.items.length) {
        const keyOf = (item: unknown) => (item as { name?: string })?.name ?? item;
        const names = new Set(remote.items.map(keyOf));
        // Never discard two differently configured searches/views just because
        // they have the same label, or silently pick a different manual order.
        const collision = (kind === "search" || kind === "my-views") && current.items.some(item =>
          remote.items.some(other => keyOf(item) === keyOf(other) && !same(item, other)));
        const localIds = new Set(current.items);
        const orderChanged = kind === "my-order" && !same(
          current.items.filter(id => names.has(id)), remote.items.filter(id => localIds.has(id)));
        if (collision || orderChanged) {
          this.conflicts.set(kind, remote);
          this.write(kind, current.items);
          continue;
        }
        const extras = current.items.filter(item => {
          const key = keyOf(item);
          if (names.has(key)) return false;
          names.add(key);
          return true;
        });
        if (extras.length) {
          this.lists.set(kind, remote);
          this.write(kind, [...remote.items, ...extras]);
          redraw ||= !!remote.items.length;
          continue;
        }
      }
      this.accept(remote);
      redraw = true;
    }
    if (redraw) this.changed();
  }

  private async send(kind: string) {
    if (this.closed || this.offline || this.fetching || this.running.has(kind) || this.conflicts.has(kind)) return;
    this.running.add(kind);
    this.paint();
    try {
      while (!this.closed && this.pending.has(kind)) {
        const list = this.lists.get(kind)!;
        const res = await apiRequest<PersonalListsResponse>(this.url, "PUT", { ...list, userId: this.user });
        if (this.closed) return;
        if (!res.ok || res.data.userId !== this.user || res.data.workspaceId !== this.workspace || res.data.revision !== list.revision + 1) {
          if (!res.ok && res.status === 409) {
            this.refreshNeeded = true;
          } else this.offline = true;
          return;
        }
        const current = this.lists.get(kind)!;
        const saved = { ...list, revision: res.data.revision };
        if (current === list) this.accept(saved);
        else {
          store(this.key(kind), saved);
          const next = { ...current, revision: saved.revision };
          this.lists.set(kind, next);
          store(this.key(kind) + ":draft", next, true);
        }
      }
    } finally {
      this.running.delete(kind);
      if (this.refreshNeeded && !this.running.size) void this.refresh();
      this.paint();
    }
  }

  private paint() {
    if (this.closed) return;
    const { t } = this.i18n;
    const banner = this.banner;
    banner.replaceChildren();
    banner.hidden = !this.conflicts.size && !this.offline && !this.pending.size;
    const conflict = this.conflicts.values().next().value;
    if (conflict) {
      const { kind } = conflict;
      banner.append(t("personal.conflict") + " " + t(("personal.kind." + kind) as Parameters<typeof t>[0]),
        el("button", { text: t("personal.remote"), on: { click: () => {
          this.accept(conflict); this.paint(); this.changed();
        } } }),
        el("button", { text: t("personal.local"), on: { click: () => {
          const items = this.read(kind);
          this.conflicts.delete(kind); this.lists.set(kind, conflict); this.write(kind, items);
        } } }));
    } else if (this.offline) {
      banner.append(t("personal.offline"), el("button", { text: t("personal.retry"),
        on: { click: () => void this.refresh() } }));
    } else if (this.pending.size) banner.append(t("personal.syncing"));
  }
}
