import type { ProjectId, TaskPublicId } from "@prood/domain";

const prefix = "prood:comment:v1:";
const lifetime = 24 * 60 * 60 * 1000;
type Draft = { projectId: ProjectId; text: string; expires: number };

// sessionStorage keeps simultaneous editors in different tabs independent.
export class CommentDrafts {
  private memory = new Map<string, Draft>();
  private key(scope: string, task: TaskPublicId) { return prefix + scope + ":" + task; }

  save(scope: string, task: TaskPublicId, projectId: ProjectId, text: string): boolean {
    if (!scope) return false;
    const key = this.key(scope, task);
    if (!text.trim()) {
      this.remove(key);
      return true;
    }
    // Restoring TimelineKit and explicitly keeping a draft both emit the
    // current text again. Only a real edit should restart the retention period.
    const previous = this.memory.get(key);
    const draft = previous?.projectId === projectId && previous.text === text
      ? previous : { projectId, text, expires: Date.now() + lifetime };
    this.memory.set(key, draft);
    try {
      sessionStorage.setItem(key, JSON.stringify(draft));
      return true;
    } catch {
      // An older value must not reappear after a failed write.
      try { sessionStorage.removeItem(key); } catch { /* storage disabled */ }
      return false;
    }
  }

  private read(key: string): Draft | undefined {
    let draft = this.memory.get(key);
    if (!draft) {
      try { draft = JSON.parse(sessionStorage.getItem(key) ?? "null"); } catch { /* unavailable */ }
    }
    if (draft && typeof draft.text === "string" && typeof draft.projectId === "string" &&
        Number.isFinite(draft.expires) && draft.expires > Date.now()) return draft;
    this.remove(key);
  }

  restore(scope: string, task: TaskPublicId, project: ProjectId) {
    if (!scope) return;
    const key = this.key(scope, task);
    const draft = this.read(key);
    if (draft?.projectId === project) {
      this.memory.set(key, draft);
      return draft.text;
    }
    this.remove(key);
  }

  forget(scope: string, task: TaskPublicId) { this.remove(this.key(scope, task)); }

  private remove(key: string) {
    this.memory.delete(key);
    try { sessionStorage.removeItem(key); } catch { /* storage disabled */ }
  }

  private keys() {
    const keys = new Set(this.memory.keys());
    try {
      for (const key of Object.keys(sessionStorage)) if (key.startsWith(prefix)) keys.add(key);
    } catch { /* memory-only */ }
    return keys;
  }

  hasDraftsForUser(user: string): boolean {
    for (const key of this.keys()) {
      if (key.startsWith(prefix + user + ":") && this.read(key)) return true;
    }
    return false;
  }

  clear(scope?: string, allowed?: Set<ProjectId>) {
    for (const key of this.keys()) {
      if (scope && !key.startsWith(prefix + scope + ":")) continue;
      const draft = allowed && this.read(key);
      if (!allowed || (draft && !allowed.has(draft.projectId))) this.remove(key);
    }
  }
}
