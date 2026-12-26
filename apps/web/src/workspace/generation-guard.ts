export type GenerationScope =
  | "session"
  | "workspace"
  | "workspaceAuthority"
  | "project"
  | "authority";

export type WorkspaceOperationKey =
  | "applySession"
  | "workspaceData"
  | "searchOpen"
  | "searchSelection"
  | "projectData"
  | "createProject"
  | "createTask"
  | "applyTaskTemplate"
  | "templateMutation"
  | "templatesLoad"
  | "workspaceSettingsSave"
  | "projectSettingsSave"
  | "viewTabMutation"
  | "viewTabsLoad"
  | "viewLayoutSave"
  | "taskPane"
  | "noteNavigation"
  | "messageNavigation"
  | "routeNavigation"
  | "unreadCount";

export interface AuthoritySnapshot {
  readonly userId: string;
  readonly workspaceId: string;
  readonly workspaceRole: string;
  readonly projectId: string;
  readonly projectRole: string;
}

export interface GenerationToken {
  readonly scope: GenerationScope;
  readonly session: number;
  readonly workspace: number;
  readonly project: number;
  readonly authority: number;
  readonly opKey: WorkspaceOperationKey;
  readonly opSeq: number;
}

/**
 * Returns `true` when the active user, workspace role, or active project role
 * has shifted compared to the previously observed authority snapshot (UI-01 / AC-34).
 */
export function hasAuthorityChanged(
  prev: AuthoritySnapshot | null,
  next: AuthoritySnapshot | null,
): boolean {
  if (prev === null) {
    return false;
  }
  if (next === null) {
    return true;
  }
  if (prev.userId !== next.userId) {
    return true;
  }
  if (
    prev.workspaceId === next.workspaceId &&
    prev.workspaceRole !== "" &&
    prev.workspaceRole !== next.workspaceRole
  ) {
    return true;
  }
  if (
    prev.projectId !== "" &&
    prev.projectId === next.projectId &&
    prev.projectRole !== "" &&
    prev.projectRole !== next.projectRole
  ) {
    return true;
  }
  return false;
}

/**
 * Tracks monotonic session, workspace, project, authority, and per-operation
 * generations so stale async responses and transient drafts are discarded cleanly
 * across navigation, sign-out, and privilege changes (`UI-01` / `AC-34`).
 */
export class WorkspaceGenerationGuard {
  private session = 0;
  private workspace = 0;
  private project = 0;
  private authority = 0;
  private lastAuthority: AuthoritySnapshot | null = null;
  private readonly opSeqs: Record<WorkspaceOperationKey, number> = {
    applySession: 0,
    workspaceData: 0,
    searchOpen: 0,
    searchSelection: 0,
    projectData: 0,
    createProject: 0,
    createTask: 0,
    applyTaskTemplate: 0,
    templateMutation: 0,
    templatesLoad: 0,
    workspaceSettingsSave: 0,
    projectSettingsSave: 0,
    viewTabMutation: 0,
    viewTabsLoad: 0,
    viewLayoutSave: 0,
    taskPane: 0,
    noteNavigation: 0,
    messageNavigation: 0,
    routeNavigation: 0,
    unreadCount: 0,
  };

  begin(
    opKey: WorkspaceOperationKey,
    scope: GenerationScope,
  ): GenerationToken {
    const opSeq = (this.opSeqs[opKey] += 1);
    return {
      scope,
      session: this.session,
      workspace: this.workspace,
      project: this.project,
      authority: this.authority,
      opKey,
      opSeq,
    };
  }

  capture(
    opKey: WorkspaceOperationKey,
    scope: GenerationScope,
  ): GenerationToken {
    return {
      scope,
      session: this.session,
      workspace: this.workspace,
      project: this.project,
      authority: this.authority,
      opKey,
      opSeq: this.opSeqs[opKey],
    };
  }

  isCurrent(token: GenerationToken): boolean {
    if (this.opSeqs[token.opKey] !== token.opSeq) {
      return false;
    }
    if (this.session !== token.session) {
      return false;
    }
    if (
      (token.scope === "workspace" ||
        token.scope === "workspaceAuthority" ||
        token.scope === "project" ||
        token.scope === "authority") &&
      this.workspace !== token.workspace
    ) {
      return false;
    }
    if (
      (token.scope === "project" || token.scope === "authority") &&
      this.project !== token.project
    ) {
      return false;
    }
    if (
      (token.scope === "workspaceAuthority" || token.scope === "authority") &&
      this.authority !== token.authority
    ) {
      return false;
    }
    return true;
  }

  bumpOp(opKey: WorkspaceOperationKey): number {
    this.opSeqs[opKey] += 1;
    return this.opSeqs[opKey];
  }

  getOpSeq(opKey: WorkspaceOperationKey): number {
    return this.opSeqs[opKey];
  }

  getSessionGeneration(): number {
    return this.session;
  }

  invalidateProjectMutations(): void {
    this.opSeqs.createTask += 1;
    this.opSeqs.applyTaskTemplate += 1;
    this.opSeqs.templateMutation += 1;
    this.opSeqs.templatesLoad += 1;
    this.opSeqs.projectSettingsSave += 1;
    this.opSeqs.viewTabMutation += 1;
    this.opSeqs.viewTabsLoad += 1;
    this.opSeqs.viewLayoutSave += 1;
  }

  invalidateWorkspaceMutations(): void {
    this.invalidateProjectMutations();
    this.opSeqs.workspaceSettingsSave += 1;
    this.opSeqs.createProject += 1;
  }

  invalidateProject(): void {
    this.project += 1;
    this.invalidateProjectMutations();
    this.opSeqs.projectData += 1;
    this.opSeqs.taskPane += 1;
    this.opSeqs.noteNavigation += 1;
  }

  invalidateWorkspace(): void {
    this.workspace += 1;
    this.project += 1;
    this.authority += 1;
    this.invalidateWorkspaceMutations();
    this.opSeqs.workspaceData += 1;
    this.opSeqs.projectData += 1;
    this.opSeqs.taskPane += 1;
    this.opSeqs.noteNavigation += 1;
    this.opSeqs.unreadCount += 1;
  }

  invalidateSession(): void {
    this.session += 1;
    this.invalidateWorkspace();
    this.lastAuthority = null;
  }

  syncAuthority(next: AuthoritySnapshot | null): boolean {
    const changed = hasAuthorityChanged(this.lastAuthority, next);
    this.lastAuthority = next;
    if (!changed) {
      return false;
    }
    this.authority += 1;
    this.invalidateWorkspaceMutations();
    return true;
  }
}
