import { CONTRACT_VERSION, type PlanningResponse, type RequestForm, type WeeklyReport } from "@prood/contracts";
import {
  canManageProject, canReadProject, DEFAULT_WORKSPACE_TIMEZONE, formatDateInTimezone,
  isProjectHealthStatus, isValidEntityId, isValidIsoDate, type AuditActorContext, type UserId,
} from "@prood/domain";
import type { ProjectRecord, TransactionRepositories } from "../persistence.js";
import { resolveActorProjectRole } from "../work-helpers.js";
import { fail, isPlainObject, RollbackWorkResultError, runWorkTx, type WorkRuntime } from "./shared.js";
import type { CreateTaskInTxFn } from "./tasks-use-cases.js";

export type Reports = { draft: WeeklyReport | null; published: WeeklyReport[] };
type Publication = { publisher: UserId; form: RequestForm | null };
type Requests = { contractVersion: typeof CONTRACT_VERSION; forms?: RequestForm[]; accepted?: boolean };
const valid = (value: unknown, size: number): value is string => typeof value === "string" && value.length <= size;
const missing = () => fail(404, "NOT_FOUND", "error.notFound");
const invalid = () => fail(400, "VALIDATION_ERROR", "error.validation");
const conflict = () => fail(409, "VERSION_CONFLICT", "error.versionConflict");

export function createPlanningUseCases(runtime: WorkRuntime, create: CreateTaskInTxFn) {
  const { deps, trackedUow, evaluateProjectAuthz } = runtime;
  async function allowed(repos: TransactionRepositories, actor: AuditActorContext, project: ProjectRecord,
    action: "admin" | "read") {
    const role = await resolveActorProjectRole(repos, actor.userId, project);
    const legacyAllowed = action === "admin" ? canManageProject(role) : canReadProject(role);
    return legacyAllowed && (await evaluateProjectAuthz(repos, actor, project, {
      resourceType: "project", resourceId: project.id, resourceVersion: project.version, action, legacyAllowed,
    })).allowed;
  }

  return {
    projectPlanning(actor: AuditActorContext, id: string, change?: { body: unknown }) {
      return runWorkTx<PlanningResponse>(trackedUow, async repos => {
        if (!actor.userId || !isValidEntityId("prj", id)) return missing();
        const project = await repos.projects.findById(id);
        if (!project || project.deletedAt || !await allowed(repos, actor, project, "read")) return missing();
        const admin = !project.archivedAt && await allowed(repos, actor, project, "admin");
        if (change && !admin) return missing();
        const [reports] = await repos.portfolios.planning([id], "reports");
        const data = (reports?.content as Reports | undefined) ?? { draft: null, published: [] };
        const [config] = admin ? await repos.portfolios.planning([id], "form") : [];
        let form = (config?.content as Publication | undefined)?.form ?? null;
        let formRevision = config?.revision ?? 0;
        let reportRevision = reports?.revision ?? 0;
        if (change) {
          const body = change.body;
          if (!isPlainObject(body)) return invalid();
          if (body.action === "form") {
            if (body.revision !== formRevision) return conflict();
            if (body.enabled === false) form = null;
            else {
              if (body.enabled !== true || !valid(body.name, 100) || !body.name.trim() ||
                  typeof body.descriptionRequired !== "boolean" || typeof body.dueRequired !== "boolean") return invalid();
              form = { token: "req_" + deps.idGenerator.next("tsk").slice(4), name: body.name.trim(),
                descriptionRequired: body.descriptionRequired, dueRequired: body.dueRequired };
            }
            if (!await repos.portfolios.savePlan({ projectId: id, kind: "form", revision: formRevision,
              content: { publisher: actor.userId, form } })) return conflict();
            formRevision++;
          } else if (body.action === "draft" || body.action === "publish") {
            if (body.revision !== reportRevision) return conflict();
            if (!isProjectHealthStatus(body.health) || !valid(body.progress, 4000) ||
                !valid(body.concerns, 4000) || !valid(body.next, 4000) ||
                (body.action === "publish" && !body.progress.trim())) return invalid();
            const settings = await repos.workspaceSettings.findByWorkspaceId(project.workspaceId);
            const entry = { health: body.health, progress: body.progress.trim(), concerns: body.concerns.trim(),
              next: body.next.trim(), author: actor.userId,
              date: formatDateInTimezone(deps.clock.now(), settings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE) };
            data.draft = body.action === "draft" ? entry : null;
            if (body.action === "publish") data.published.unshift(entry);
            if (!await repos.portfolios.savePlan({ projectId: id, kind: "reports", revision: reportRevision,
              content: data })) return conflict();
            reportRevision++;
          } else return invalid();
        }
        return { ok: true, data: { contractVersion: CONTRACT_VERSION, published: data.published,
          ...(admin ? { editor: { formRevision, form, draft: data.draft, reportRevision } } : {}) } };
      });
    },

    internalRequests(actor: AuditActorContext, workspace: string, submit?: { body: unknown }) {
      return runWorkTx<Requests>(trackedUow, async repos => {
        if (!actor.userId || !isValidEntityId("wks", workspace)) return missing();
        const membership = await repos.memberships.findByWorkspaceAndUser(workspace, actor.userId);
        if (!membership || membership.role === "viewer") return missing();
        const body = submit?.body;
        if (submit && (!isPlainObject(body) || typeof body.token !== "string")) return invalid();
        const projects = await repos.projects.listByWorkspace(workspace, { includeArchived: false });
        const active = new Map(projects.filter(p => !p.deletedAt && !p.archivedAt).map(p => [p.id, p]));
        const configs = await repos.portfolios.planning([...active.keys()], "form");
        const forms: RequestForm[] = [];
        for (const config of configs) {
          const project = active.get(config.projectId);
          const { publisher, form } = config.content as Publication;
          if (!project || !form || (submit && (!isPlainObject(body) || body.token !== form.token))) continue;
          // A published form delegates only the fixed task fields. Recheck its
          // publisher on every use and never expose project metadata to senders.
          const principal: AuditActorContext = { ...actor, userId: publisher };
          if (!await allowed(repos, principal, project, "read") || !await allowed(repos, principal, project, "admin")) continue;
          if (!submit) { forms.push(form); continue; }
          if (!isPlainObject(body) || !valid(body.title, 200) || !body.title.trim() ||
              !valid(body.description, 8000) || (form.descriptionRequired && !body.description.trim()) ||
              !valid(body.key, 48) || !/^[a-zA-Z0-9_-]{12,48}$/.test(body.key) ||
              (body.dueOn === null ? form.dueRequired : !valid(body.dueOn, 10) || !isValidIsoDate(body.dueOn))) return invalid();
          const [current] = await repos.portfolios.planning([project.id], "form", true);
          if (current?.revision !== config.revision) return conflict();
          const result = await create(repos, principal, { kind: "projectId", projectId: project.id }, {
            title: body.title.trim(), description: body.description, dueOn: typeof body.dueOn === "string" ? body.dueOn : null,
            idempotencyKey: [form.token, actor.userId, body.key].join(":"),
          }, { submittedBy: actor.userId });
          if (!result.ok) throw new RollbackWorkResultError(result.status === 409 ? conflict() : invalid());
          return { ok: true, data: { contractVersion: CONTRACT_VERSION, accepted: true } };
        }
        if (submit) return missing();
        return { ok: true, data: { contractVersion: CONTRACT_VERSION, forms } };
      });
    },
  };
}
