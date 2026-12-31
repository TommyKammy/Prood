import { digest } from "../business-app-auth.js";
import { CONTRACT_VERSION, type PlanningResponse, type RequestForm, type RequestQuestion, type WeeklyReport, type ReportHighlight, type PortfolioProfile } from "@prood/contracts";
import {
  REQUEST_DESCRIPTION_LIMIT, requestDescription, addDaysToIsoDate, completionWeek, isTaskCompleted, type CustomFieldId, type SectionId,
  canWriteProjectTasks, canManageProject, canReadProject, DEFAULT_WORKSPACE_TIMEZONE, formatDateInTimezone,
  isProjectHealthStatus, isValidEntityId, isValidIsoDate, type AuditActorContext, type UserId,
} from "@prood/domain";
import type { ProjectRecord, TransactionRepositories } from "../persistence.js";
import { resolveActorProjectContext } from "../work-helpers.js";
import { fail, isPlainObject, RollbackWorkResultError, runWorkTx, type WorkRuntime } from "./shared.js";
import type { CreateTaskInTxFn } from "./tasks-use-cases.js";

type Reference = Pick<ReportHighlight, "taskId" | "section">;
type StoredReport = Omit<WeeklyReport, "highlights"> & { highlights?: Reference[] };
export type Reports = { profile?: PortfolioProfile; draft: StoredReport | null; published: StoredReport[] };

/** Clears `profile.leadId` when the referenced user can no longer write tasks in `project`. */
export async function clearInvalidProjectLeadInTx(
  repos: TransactionRepositories,
  project: ProjectRecord,
  targetUserId?: UserId,
): Promise<"unchanged" | "cleared" | "conflict"> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const [reports] = await repos.portfolios.planning([project.id], "reports");
    if (!reports) return "unchanged";
    const data = (reports.content as Reports | undefined) ?? { draft: null, published: [] };
    const currentLeadId = data.profile?.leadId ?? null;
    if (!currentLeadId || (targetUserId !== undefined && currentLeadId !== targetUserId)) {
      return "unchanged";
    }
    const leadUser = await repos.users.findById(currentLeadId);
    const leadContext =
      leadUser && leadUser.disabledAt == null
        ? await resolveActorProjectContext(repos, currentLeadId, project)
        : null;
    if (leadContext && canWriteProjectTasks(leadContext.role)) {
      return "unchanged";
    }
    const nextData: Reports = {
      ...data,
      profile: {
        priority: data.profile?.priority ?? null,
        leadId: null,
      },
    };
    const saved = await repos.portfolios.savePlan({
      projectId: project.id,
      kind: "reports",
      revision: reports.revision,
      content: nextData,
    });
    if (saved) return "cleared";
  }
  return "conflict";
}
type Routing = { sectionId?: SectionId; fieldId?: CustomFieldId; fieldVersion?: number };
export type Publication = { publisher: UserId; form: RequestForm | null; routing?: Routing };

async function requestOptions(repos: TransactionRepositories, project: ProjectRecord, routing: Routing) {
  if (routing.sectionId && (await repos.sections.findById(routing.sectionId))?.projectId !== project.id) return null;
  if (!routing.fieldId) return { options: [] };
  const field = await repos.customFields.findDefinitionById(routing.fieldId);
  if (!field || field.deletedAt || field.projectId !== project.id || field.fieldType !== "single_select" ||
      (routing.fieldVersion !== undefined && routing.fieldVersion !== field.version)) return null;
  const options = field.options.filter(item => !item.archived);
  return options.length ? { options, version: field.version } : null;
}

type Requests = { contractVersion: typeof CONTRACT_VERSION; forms?: RequestForm[]; accepted?: boolean };
const valid = (value: unknown, size: number): value is string => typeof value === "string" && value.length <= size;
const missing = () => fail(404, "NOT_FOUND", "error.notFound");
const invalid = () => fail(400, "VALIDATION_ERROR", "error.validation");
const conflict = () => fail(409, "VERSION_CONFLICT", "error.versionConflict");

export function createPlanningUseCases(runtime: WorkRuntime, create: CreateTaskInTxFn) {
  const { deps, trackedUow, evaluateProjectAuthz, appendOutbox } = runtime;
  async function access(repos: TransactionRepositories, actor: AuditActorContext, project: ProjectRecord) {
    const context = await resolveActorProjectContext(repos, actor.userId, project);
    if (!context || !canReadProject(context.role)) return null;
    const { role, preloadedContext } = context;
    const check = async (action: "admin" | "read") => (await evaluateProjectAuthz(repos, actor, project, {
      resourceType: "project", resourceId: project.id, resourceVersion: project.version, action,
      legacyAllowed: true, preloadedContext,
    })).allowed;
    if (!await check("read")) return null;
    return { preloadedContext, admin: !project.archivedAt && canManageProject(role) && await check("admin") };
  }

  return {
    projectPlanning(actor: AuditActorContext, id: string, change?: { body: unknown }) {
      return runWorkTx<PlanningResponse>(trackedUow, async repos => {
        if (!actor.userId || !isValidEntityId("prj", id)) return missing();
        // Serialize form publication with field removal and profile lead changes with membership updates.
        const project =
          change &&
          isPlainObject(change.body) &&
          (change.body.action === "form" || change.body.action === "profile")
            ? await repos.projects.findByIdForUpdate(id)
            : await repos.projects.findById(id);
        if (!project || project.deletedAt) return missing();
        const permissions = await access(repos, actor, project);
        if (!permissions) return missing();
        const { admin, preloadedContext } = permissions;
        if (change && !admin) return missing();
        const [reports] = await repos.portfolios.planning([id], "reports");
        const data = (reports?.content as Reports | undefined) ?? { draft: null, published: [] };
        const [config] = admin ? await repos.portfolios.planning([id], "form") : [];
        let form = (config?.content as Publication | undefined)?.form ?? null;
        let routing = (config?.content as Publication | undefined)?.routing ?? {};
        let formRevision = config?.revision ?? 0;
        let reportRevision = reports?.revision ?? 0;
        const settings = await repos.workspaceSettings.findByWorkspaceId(project.workspaceId);
        const timezone = settings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
        const today = formatDateInTimezone(deps.clock.now(), timezone);
        const week = completionWeek(today, timezone);
        const upcomingEnd = addDaysToIsoDate(today, 7);
        const suggestions: ReportHighlight[] = [];
        const referenced = new Set([...data.published, data.draft].flatMap(r => r?.highlights?.map(h => h.taskId) ?? []));
        const visible = new Map<string, Pick<ReportHighlight, "title" | "date">>();
        // Only native tasks (including inherited subtasks) can be cited. Recheck every reader,
        // including after a task has been moved, deleted, or its access policy changed.
        if ((admin || referenced.size) && (await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "task", resourceId: project.id, resourceVersion: project.version,
          action: "list", legacyAllowed: true, preloadedContext, entryPoint: "list",
        })).allowed) {
          for (const task of await runtime.collectProjectTasksInTx(repos, id)) {
            const done = isTaskCompleted(task);
            const date = done ? week.date(task.completedAt) : task.dueOn;
            const section = !admin || !date ? null : done
              ? (date >= week.start && date <= week.end ? "progress" : null)
              : date < today ? "concerns" : date <= upcomingEnd ? "next" : null;
            if (!section && !referenced.has(task.id)) continue;
            if (!(await evaluateProjectAuthz(repos, actor, project, {
              resourceType: "task", resourceId: task.id, resourceVersion: task.version,
              action: "read", legacyAllowed: true, preloadedContext, entryPoint: "list",
            })).allowed) continue;
            visible.set(task.id, { title: task.title, date });
            if (section) suggestions.push({ taskId: task.id, section, title: task.title, date });
          }
        }
        function present({ highlights, ...report }: StoredReport): WeeklyReport {
          const links = (highlights ?? []).flatMap(ref => {
            const task = visible.get(ref.taskId);
            return task ? [{ ...ref, ...task }] : [];
          });
          return links.length ? { ...report, highlights: links } : report;
        }
        if (change) {
          const body = change.body;
          if (!isPlainObject(body)) return invalid();
          if (typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) || body.revision < 0) return invalid();
          if (body.action === "form") {
            if (body.revision !== formRevision) return conflict();
            routing = {};
            if (body.enabled === false) form = null;
            else {
              if (body.enabled !== true || !valid(body.name, 100) || !body.name.trim() ||
                  typeof body.descriptionRequired !== "boolean" || typeof body.dueRequired !== "boolean") return invalid();
              if (body.sectionId != null) {
                if (typeof body.sectionId !== "string" || !isValidEntityId("sec", body.sectionId)) return invalid();
                routing.sectionId = body.sectionId;
              }
              if (body.fieldId != null) {
                if (typeof body.fieldId !== "string" || !isValidEntityId("cfd", body.fieldId)) return invalid();
                routing.fieldId = body.fieldId;
              }
              const mapping = await requestOptions(repos, project, routing);
              if (!mapping) return invalid();
              if (mapping.version !== undefined) {
                if (typeof body.fieldVersion !== "number" || !Number.isSafeInteger(body.fieldVersion) || body.fieldVersion < 1) return invalid();
                if (body.fieldVersion !== mapping.version) return conflict();
                routing.fieldVersion = mapping.version;
              }
              const questions: RequestQuestion[] = [];
              if (body.questions !== undefined) {
                if (!Array.isArray(body.questions) || body.questions.length > 30) return invalid();
                for (const q of body.questions) {
                  if (!isPlainObject(q) || !valid(q.label,100) || !q.label.trim() || /[\r\n]/.test(q.label) ||
                      typeof q.when !== "string" || !mapping.options.some(o=>o.label === q.when) ||
                      (q.kind !== "text" && q.kind !== "date") ||
                      typeof q.required !== "boolean") return invalid();
                  const label = q.label.trim();
                  if (questions.some(p=>p.when === q.when && p.label === label)) return invalid();
                  questions.push({label,kind:q.kind,when:q.when,required:q.required});
                }
              }
              form = { ...(questions.length && {questions}), ...(routing.fieldId && { typeLabels: mapping.options.map(item => item.label) }),
                token: "req_" + deps.idGenerator.next("tsk").slice(4), name: body.name.trim(),
                descriptionRequired: body.descriptionRequired, dueRequired: body.dueRequired };
            }
            if (!await repos.portfolios.savePlan({ projectId: id, kind: "form", revision: formRevision,
              content: { publisher: actor.userId, form, routing } })) return conflict();
            formRevision++;
          } else if (body.action === "profile") {
            if (body.revision !== reportRevision) return conflict();
            const { priority, leadId } = body;
            if (priority !== null && priority !== "high" && priority !== "normal" && priority !== "low") return invalid();
            if (leadId !== null) {
              if (typeof leadId !== "string" || !isValidEntityId("usr", leadId)) return invalid();
              const lead = await resolveActorProjectContext(repos, leadId, project);
              if (!lead || !canWriteProjectTasks(lead.role)) return invalid();
            }
            data.profile = { priority, leadId };
            if (!await repos.portfolios.savePlan({ projectId: id, kind: "reports", revision: reportRevision,
              content: data })) return conflict();
            reportRevision++;
            await appendOutbox(repos, {
              workspaceId: project.workspaceId,
              projectId: project.id,
              eventType: "project.updated",
              action: "project.profile.update",
              outcome: "succeeded",
              actor,
              targetType: "project",
              targetId: project.id,
              reasonCode: null,
              payload: {
                projectId: project.id,
                changes: ["profile", "leadId"],
                leadId,
                priority,
              },
            });
          } else if (body.action === "draft" || body.action === "publish") {
            if (body.revision !== reportRevision) return conflict();
            if (!isProjectHealthStatus(body.health) || !valid(body.progress, 4000) ||
                !valid(body.concerns, 4000) || !valid(body.next, 4000) ||
                (body.action === "publish" && !body.progress.trim())) return invalid();
            const highlights: Reference[] = [];
            if (body.highlights !== undefined) {
              if (!Array.isArray(body.highlights) || body.highlights.length > 100) return invalid();
              const seen = new Set<string>();
              for (const ref of body.highlights) {
                if (!isPlainObject(ref) || typeof ref.taskId !== "string" || seen.has(ref.taskId) ||
                    !isValidEntityId("tsk", ref.taskId) ||
                    (ref.section !== "progress" && ref.section !== "concerns" && ref.section !== "next")) return invalid();
                if (!visible.has(ref.taskId)) return conflict();
                seen.add(ref.taskId);
                highlights.push({ taskId: ref.taskId, section: ref.section });
              }
            }
            const entry = { health: body.health, progress: body.progress.trim(), concerns: body.concerns.trim(),
              next: body.next.trim(), author: actor.userId,
              date: today, ...(highlights.length && { highlights }) };
            data.draft = body.action === "draft" ? entry : null;
            if (body.action === "publish") data.published.unshift(entry);
            if (!await repos.portfolios.savePlan({ projectId: id, kind: "reports", revision: reportRevision,
              content: data })) return conflict();
            reportRevision++;
          } else return invalid();
        }
        return { ok: true, data: { contractVersion: CONTRACT_VERSION, published: data.published.map(present),
          ...(admin ? { editor: { profile: data.profile, formRevision, form, draft: data.draft ? present(data.draft) : null, reportRevision,
            routing: { fieldId: routing.fieldId, sectionId: routing.sectionId,
              stale: !!form && !await requestOptions(repos, project, routing) },
            suggestions, week: { start: week.start, end: week.end } } } : {}) } };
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
          const { publisher, form, routing = {} } = config.content as Publication;
          if (!project || !form || (submit && (!isPlainObject(body) || body.token !== form.token))) continue;
          // A published form delegates only the fixed task fields. Recheck its
          // publisher on every use and never expose project metadata to senders.
          const principal: AuditActorContext = { ...actor, userId: publisher };
          if (!(await access(repos, principal, project))?.admin) continue;
          const mapping = await requestOptions(repos, project, routing);
          if (!mapping) {
            if (submit) return conflict();
            continue;
          }
          if (!submit) { forms.push(form); continue; }
          if (!isPlainObject(body) || !valid(body.title, 200) || !body.title.trim() ||
              !valid(body.description, REQUEST_DESCRIPTION_LIMIT) || (form.descriptionRequired && !body.description.trim()) ||
              !valid(body.key, 86) || !/^(?:[a-zA-Z0-9_-]{12,48}|p1\.[a-f0-9]{32}\.[0-9]{13}\.[a-f0-9-]{36})$/.test(body.key) ||
              (body.dueOn === null ? form.dueRequired : !valid(body.dueOn, 10) || !isValidIsoDate(body.dueOn))) return invalid();
          const option = typeof body.requestType === "string"
            ? mapping.options.find(o => o.label === body.requestType) : undefined;
          if (routing.fieldId ? !option : body.requestType != null) return invalid();
          // Only accept answers to the published branch. Labels come from the stored form.
          const questions = (form.questions ?? []).filter(q=>q.when === option?.label);
          const answers = body.answers === undefined ? [] : body.answers;
          if (!Array.isArray(answers) || answers.length !== questions.length) return invalid();
          for (const [i,q] of questions.entries()) {
            const value: unknown = answers[i];
            if (!valid(value,400) || /[\r\n]/.test(value) || (q.required && !value.trim()) ||
                (q.kind === "date" && value && !isValidIsoDate(value))) return invalid();
          }
          const description = requestDescription(body.description,questions,answers);
          if (description.length > REQUEST_DESCRIPTION_LIMIT) return fail(400,"VALIDATION_ERROR","planning.tooLong");
          // Publication locks project -> form. Take the task writer lock first
          // so a concurrent unpublish cannot hold the project while waiting for us.
          if (!await repos.projects.lockForTaskWrite(project.id)) return conflict();
          const [current] = await repos.portfolios.planning([project.id], "form", true);
          if (current?.revision !== config.revision) return conflict();
          const result = await create(repos, principal, { kind: "projectId", projectId: project.id }, {
            title: body.title.trim(), description, dueOn: typeof body.dueOn === "string" ? body.dueOn : null,
            ...(routing.sectionId && { sectionId: routing.sectionId }),
            ...(routing.fieldId && option && { customFields: { [routing.fieldId]: option.id } }),
            // Keep the full time-bearing key readable until the repository validates it.
            // A 128-bit scope digest keeps the composite within the 128-character limit.
            idempotencyKey: body.key.startsWith("p1.")
              ? body.key + ":" + (await digest(form.token + ":" + actor.userId)).slice(0, 32)
              : [form.token, actor.userId, body.key].join(":"),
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
