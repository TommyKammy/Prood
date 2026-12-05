import {
  matchesTrigger,
  parseRule,
  type Delivery,
  type EffectReceipt,
  type RuleDefinition,
  type Subscription,
  type TaskField,
} from "../automation.js";
import {
  compileRuleToDraflowWorkflow,
  inspectDraflowWorkflowConstraints,
  type DraflowWorkflowDocument,
} from "../automation-compiler.js";
import {
  isDraflowPublicationError,
  type DraflowHttpGrantIssue,
  type DraflowHttpGrantReport,
  type DraflowPublicationChange,
} from "../draflow-publication.js";
import {
  canManageProject,
  canReadProject,
  canWriteProjectTasks,
  isValidEntityId,
  type AuditActorContext,
  type ProjectId,
  type StatusId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type {
  ProjectRecord,
  TaskRecord,
  TransactionRepositories,
} from "../persistence.js";
import {
  resolveActorProjectRole,
  resolveTaskEffectiveProject,
} from "../work-helpers.js";
import {
  fail,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

export function createAutomationUseCases(runtime: WorkRuntime) {
  const { deps, trackedUow, appendOutbox, collectProjectTasksInTx } = runtime;

  async function allowedValue(
    repos: TransactionRepositories,
    project: ProjectRecord,
    field: TaskField,
    value: string | null,
  ) {
    if (value === null) return true;
    if (field === "statusId")
      return (
        isValidEntityId("sts", value) &&
        (await repos.statuses.findById(value))?.projectId === project.id
      );
    return (
      isValidEntityId("usr", value) &&
      canReadProject(await resolveActorProjectRole(repos, value, project))
    );
  }
  async function visibleFilters(
    repos: TransactionRepositories,
    project: ProjectRecord,
    def: RuleDefinition,
  ) {
    const field = def.when === "status.changed" ? "statusId" : "assigneeId";
    for (const value of [def.from, def.to])
      if (value !== undefined && !(await allowedValue(repos, project, field, value)))
        return false;
    return true;
  }
  async function validCandidates(
    repos: TransactionRepositories,
    project: ProjectRecord,
    def: RuleDefinition,
  ) {
    return (
      (await visibleFilters(repos, project, def)) &&
      ((typeof def.action.value === "object" && def.action.value !== null) ||
        (await allowedValue(
          repos,
          project,
          def.action.field,
          def.action.value as string | null,
        )))
    );
  }

  async function evaluate(repos: TransactionRepositories, d: Delivery, draft?: Subscription) {
    await repos.projects.lockForTaskWrite(d.project);
    const p = d.proposal;
    const task = await repos.tasks.findById(p.task, true);
    const resolved = task && (await resolveTaskEffectiveProject(repos, task));
    const sub =
      draft ?? (await repos.automation.rules(d.project)).find((r) => r.rule === d.rule);
    const field = p.definition.action.field;
    const ref = p.definition.action.value;
    const value = ref !== null && typeof ref === "object" ? p.fields[ref.event] : ref;
    const authorized = !!(
      task &&
      resolved &&
      task.workspaceId === d.organization &&
      resolved.project.id === d.project &&
      sub?.enabled &&
      sub.delegation === p.delegation &&
      sub.actor === p.delegate &&
      canWriteProjectTasks(
        await resolveActorProjectRole(repos, p.delegate, resolved.project),
      ) &&
      (await visibleFilters(repos, resolved.project, p.definition)) &&
      (await allowedValue(repos, resolved.project, field, value))
    );
    const status = !authorized
      ? "denied"
      : task!.version !== p.version ||
          (p.definition.ifUnassigned && task!.assigneeId !== null)
        ? "skipped"
        : "prepared";
    return { status, field, value, authorized, task, resolved };
  }

  async function change(
    repos: TransactionRepositories,
    d: Delivery,
    task: TaskRecord,
    field: TaskField,
    value: string | null,
    run: string,
    undo: boolean,
  ) {
    const updated = await repos.tasks.update(task.id, {
      ...(field === "assigneeId"
        ? { assigneeId: value as UserId | null }
        : { statusId: value as StatusId | null }),
      updatedAt: deps.clock.now().toISOString(),
    });
    if (!updated) throw Error("Task disappeared during operation");
    await appendOutbox(
      repos,
      {
        workspaceId: d.organization,
        projectId: d.project,
        eventType: "task.updated",
        action: "task.update",
        outcome: "succeeded",
        actor: {
          actorType: "user",
          userId: d.proposal.delegate,
          channel: "automation",
          parentRun: run,
        },
        targetType: "task",
        targetId: task.id,
        reasonCode: null,
        payload: {
          taskId: task.id,
          projectId: d.project,
          taskVersion: updated.version,
          before: { statusId: task.statusId, assigneeId: task.assigneeId },
          after: { statusId: updated.statusId, assigneeId: updated.assigneeId },
          changes: { [field]: value },
          rule: d.rule,
          revision: d.revision,
          run,
          origin: d.proposal.origin,
          compensation: undo,
        },
      },
      undefined,
      d,
    );
    return updated.version;
  }

  return {
    async manageAutomation(
      actor: AuditActorContext,
      projectId: ProjectId,
      rule: string,
      command: Record<string, unknown>,
    ): Promise<
      WorkUseCaseResult<{
        rule: string;
        revision: number;
        project: ProjectId;
        delegate: UserId;
        delegateName: string;
        projectName: string;
        labels: Record<string, string>;
        enabled: boolean;
        definition: RuleDefinition;
        draflowWorkflowId?: string | null;
        draflowRevision?: number | null;
        draflowReviewDigest?: string | null;
        httpGrantCheckedAt?: string | null;
        workflow?: DraflowWorkflowDocument;
        draflow?: {
          connected: boolean;
          workflowId: string;
          activeRevision?: number | null;
          review?: string;
          changes?: readonly DraflowPublicationChange[];
          httpGrants?: DraflowHttpGrantReport;
        };
      }>
    > {
      const op = command.op;
      if (
        !/^[A-Za-z0-9_-]{1,80}$/.test(rule) ||
        typeof op !== "string" ||
        !["preview", "check_grants", "publish", "stop"].includes(op) ||
        Object.keys(command).some(
          (k) =>
            ![
              "op",
              "revision",
              "definition",
              "delegate",
              "review",
              "requireHttpGrants",
              "compareActive",
            ].includes(k),
        ) ||
        (command.review !== undefined &&
          (typeof command.review !== "string" ||
            !/^[a-f0-9]{64}$/.test(command.review))) ||
        (command.requireHttpGrants !== undefined &&
          typeof command.requireHttpGrants !== "boolean") ||
        (command.compareActive !== undefined &&
          typeof command.compareActive !== "boolean")
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const stop = op === "stop";
      const checkGrants = op === "check_grants";
      const preview = op === "preview";

      const recordPublishDenial = async (
        workspaceId: WorkspaceId,
        reasonCode: string,
        payload: Record<string, unknown>,
      ) => {
        await trackedUow.run(async (repos) => {
          await appendOutbox(repos, {
            workspaceId,
            projectId,
            eventType: "automation.rule.publish.denied",
            action: "automation." + op,
            outcome: "denied",
            actor,
            targetType: "rule",
            targetId: rule,
            reasonCode,
            payload: { rule, ...payload },
          });
        });
      };

      // Tx 1: Authorize, validate inputs & revision, and compile Draflow workflow
      // graph without holding a DB transaction across external Draflow HTTP I/O.
      const prepared = await trackedUow.run(async (repos) => {
        const project = await repos.projects.findById(projectId);
        if (
          !project ||
          !actor.userId ||
          !canManageProject(
            await resolveActorProjectRole(repos, actor.userId, project),
          )
        ) {
          return fail<never>(404, "NOT_FOUND", "error.notFound");
        }
        if (!(await repos.projects.lockForTaskWrite(projectId))) {
          return fail<never>(404, "NOT_FOUND", "error.notFound");
        }
        const prior = (await repos.automation.rules(projectId)).find(
          (r) => r.rule === rule,
        );
        const expected = prior?.revision ?? 0;
        if (
          (!checkGrants || command.revision !== undefined) &&
          command.revision !== expected
        ) {
          if (op === "publish" || op === "stop") {
            await appendOutbox(repos, {
              workspaceId: project.workspaceId,
              projectId,
              eventType: "automation.rule.publish.denied",
              action: "automation." + op,
              outcome: "denied",
              actor,
              targetType: "rule",
              targetId: rule,
              reasonCode: "revision_conflict",
              payload: {
                rule,
                revision: expected,
                requestedRevision: command.revision,
                driftKind: "revision_conflict",
              },
            });
          }
          return fail<never>(409, "CONFLICT", "error.conflict", {
            currentVersion: expected,
            details: {
              driftKind: "revision_conflict",
              currentRevision: expected,
            },
          });
        }
        if (stop && !prior) {
          return fail<never>(404, "NOT_FOUND", "error.notFound");
        }
        const definition = stop ? prior!.definition : parseRule(command.definition);
        if (
          !definition ||
          (!stop &&
            (command.delegate !== actor.userId ||
              !(await validCandidates(repos, project, definition))))
        ) {
          return fail<never>(400, "VALIDATION_ERROR", "error.validation");
        }
        let workflow: DraflowWorkflowDocument;
        try {
          workflow = compileRuleToDraflowWorkflow({
            workspaceId: project.workspaceId,
            projectId,
            ruleId: rule,
            definition,
          });
        } catch {
          return fail<never>(400, "VALIDATION_ERROR", "error.validation");
        }
        const constraints = inspectDraflowWorkflowConstraints(workflow);
        if (!constraints.valid) {
          return fail<never>(400, "VALIDATION_ERROR", "error.validation");
        }

        const delegate = stop ? prior!.actor : actor.userId;
        const visibleDelegate =
          !stop ||
          canReadProject(
            await resolveActorProjectRole(repos, delegate, project),
          );
        const delegateName = visibleDelegate
          ? ((await repos.users.findById(delegate))?.displayName ?? delegate)
          : delegate;
        const labels: Record<string, string> = {};
        if (!stop) {
          for (const id of [
            definition.from,
            definition.to,
            definition.action.value,
          ]) {
            if (typeof id !== "string") continue;
            if (isValidEntityId("usr", id)) {
              labels[id] = (await repos.users.findById(id))?.displayName ?? id;
            }
            if (isValidEntityId("sts", id)) {
              labels[id] = (await repos.statuses.findById(id))?.name ?? id;
            }
          }
        }
        return {
          ok: true as const,
          data: {
            workspaceId: project.workspaceId,
            projectName: project.name,
            prior,
            expected,
            definition,
            workflow,
            delegate,
            delegateName,
            labels,
          },
        };
      });

      if (!prepared.ok) {
        return prepared;
      }

      const {
        workspaceId,
        projectName,
        prior,
        expected,
        definition,
        workflow,
        delegate,
        delegateName,
        labels,
      } = prepared.data;
      const baseData = {
        project: projectId,
        projectName,
        labels,
        rule,
        revision: expected + 1,
        delegate,
        delegateName,
        definition,
        enabled: !stop,
      };
      const draflowPort = deps.draflowPublication;
      const hasHttpRequest = Boolean(definition.httpRequest);

      // Read-only Phase 9–10 preview / HTTP grant inspection (outside DB tx)
      if (preview || checkGrants) {
        if (!draflowPort) {
          const unconfiguredIssues: DraflowHttpGrantIssue[] = hasHttpRequest
            ? [
                {
                  workflowId: workflow.id,
                  nodeId: "http_effect",
                  method: definition.httpRequest!.method,
                  destination: definition.httpRequest!.url,
                  credentialRefs: definition.httpRequest!.credentialRef
                    ? [definition.httpRequest!.credentialRef]
                    : [],
                  grantStatus: "unavailable",
                },
              ]
            : [];
          if (checkGrants && hasHttpRequest) {
            return fail(422, "HTTP_GRANT_DRIFT", "error.httpGrantDrift", {
              details: {
                workflowId: workflow.id,
                driftKind: "draflow_unconfigured",
                issues: unconfiguredIssues,
              },
            });
          }
          return {
            ok: true,
            data: {
              ...baseData,
              workflow,
              draflow: {
                connected: false,
                workflowId: workflow.id,
                httpGrants: {
                  workflowId: workflow.id,
                  blocked: unconfiguredIssues.length > 0,
                  issues: unconfiguredIssues,
                },
              },
            },
          };
        }

        try {
          const compareActive =
            command.compareActive !== undefined ? command.compareActive : true;
          if (checkGrants) {
            const httpGrants = await draflowPort.checkHttpGrants({
              workspaceId,
              workflow,
              compareActive,
            });
            return {
              ok: true,
              data: {
                ...baseData,
                workflow,
                draflow: {
                  connected: true,
                  workflowId: workflow.id,
                  activeRevision: httpGrants.activeRevision ?? null,
                  httpGrants,
                },
              },
            };
          }
          const [comparison, httpGrants] = await Promise.all([
            draflowPort.previewPublication({
              workspaceId,
              workflow,
              compareActive,
            }),
            draflowPort.checkHttpGrants({
              workspaceId,
              workflow,
              compareActive,
            }),
          ]);
          return {
            ok: true,
            data: {
              ...baseData,
              workflow,
              draflow: {
                connected: true,
                workflowId: comparison.workflowId,
                activeRevision: comparison.activeRevision,
                review: comparison.review,
                changes: comparison.changes,
                httpGrants,
              },
            },
          };
        } catch (error) {
          if (isDraflowPublicationError(error)) {
            if (error.kind === "unauthorized" || error.kind === "forbidden") {
              return fail(403, "FORBIDDEN", "error.forbidden");
            }
            if (error.kind === "invalid_workflow") {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }
            return fail(503, "SERVICE_UNAVAILABLE", "error.serviceUnavailable");
          }
          throw error;
        }
      }

      // Phase 9–10 checked release against Draflow before switching production rule
      let draflowWorkflowId: string | null =
        stop ? (prior?.draflowWorkflowId ?? workflow.id) : workflow.id;
      let draflowRevision: number | null = prior?.draflowRevision ?? null;
      let draflowReviewDigest: string | null = prior?.draflowReviewDigest ?? null;
      let httpGrantCheckedAt: string | null = prior?.httpGrantCheckedAt ?? null;
      let grantStatusAudit = "not_checked";

      if (!stop) {
        if (!draflowPort) {
          if (hasHttpRequest || command.requireHttpGrants === true) {
            const issues: DraflowHttpGrantIssue[] = hasHttpRequest
              ? [
                  {
                    workflowId: workflow.id,
                    nodeId: "http_effect",
                    method: definition.httpRequest!.method,
                    destination: definition.httpRequest!.url,
                    credentialRefs: definition.httpRequest!.credentialRef
                      ? [definition.httpRequest!.credentialRef]
                      : [],
                    grantStatus: "unavailable",
                  },
                ]
              : [];
            await recordPublishDenial(workspaceId, "http_grant_drift", {
              revision: expected,
              workflowId: workflow.id,
              driftKind: "draflow_unconfigured",
              grantStatus: "unavailable",
              issues,
            });
            return fail(422, "HTTP_GRANT_DRIFT", "error.httpGrantDrift", {
              details: {
                workflowId: workflow.id,
                driftKind: "draflow_unconfigured",
                issues,
              },
            });
          }
        } else {
          if (typeof command.review !== "string") {
            await recordPublishDenial(workspaceId, "review_required", {
              revision: expected,
              workflowId: workflow.id,
              driftKind: "review_required",
            });
            return fail(400, "VALIDATION_ERROR", "error.validation", {
              details: {
                workflowId: workflow.id,
                driftKind: "review_required",
              },
            });
          }
          const requireHttpGrants = command.requireHttpGrants !== false;
          const idempotencyKey = `prood_${deps.idGenerator.next("out")}`;
          try {
            const release = await draflowPort.releaseWorkflow({
              workspaceId,
              workflow,
              review: command.review,
              idempotencyKey,
              requireHttpGrants,
            });
            draflowWorkflowId = release.workflowId;
            draflowRevision = release.draflowRevision;
            draflowReviewDigest = release.review;
            if (requireHttpGrants) {
              httpGrantCheckedAt = deps.clock.now().toISOString();
              grantStatusAudit = "matched";
            } else {
              grantStatusAudit = "skipped";
            }
          } catch (error) {
            if (isDraflowPublicationError(error)) {
              if (error.kind === "http_grant_drift") {
                await recordPublishDenial(workspaceId, "http_grant_drift", {
                  revision: expected,
                  workflowId: workflow.id,
                  reviewDigest: command.review,
                  driftKind: "http_grant_drift",
                  grantStatus: error.issues[0]?.grantStatus ?? "blocked",
                  issues: error.issues,
                });
                return fail(422, "HTTP_GRANT_DRIFT", "error.httpGrantDrift", {
                  details: {
                    workflowId: workflow.id,
                    driftKind: "http_grant_drift",
                    issues: error.issues,
                  },
                });
              }
              if (error.kind === "revision_conflict") {
                await recordPublishDenial(workspaceId, "revision_conflict", {
                  revision: expected,
                  workflowId: workflow.id,
                  reviewDigest: command.review,
                  driftKind: "revision_conflict",
                });
                return fail(409, "CONFLICT", "error.conflict", {
                  currentVersion: expected,
                  details: {
                    workflowId: workflow.id,
                    driftKind: "revision_conflict",
                  },
                });
              }
              if (error.kind === "unauthorized" || error.kind === "forbidden") {
                await recordPublishDenial(workspaceId, "draflow_forbidden", {
                  revision: expected,
                  workflowId: workflow.id,
                  reviewDigest: command.review,
                });
                return fail(403, "FORBIDDEN", "error.forbidden");
              }
              if (error.kind === "invalid_workflow") {
                await recordPublishDenial(workspaceId, "invalid_workflow", {
                  revision: expected,
                  workflowId: workflow.id,
                });
                return fail(400, "VALIDATION_ERROR", "error.validation");
              }
              await recordPublishDenial(workspaceId, "draflow_unavailable", {
                revision: expected,
                workflowId: workflow.id,
              });
              return fail(503, "SERVICE_UNAVAILABLE", "error.serviceUnavailable");
            }
            throw error;
          }
        }
      }

      // Tx 2: Re-verify project management permission and commit production rule atomically.
      const committed = await trackedUow.run(async (repos) => {
        const project = await repos.projects.findById(projectId);
        if (
          !project ||
          !actor.userId ||
          !canManageProject(
            await resolveActorProjectRole(repos, actor.userId, project),
          )
        ) {
          return fail<never>(404, "NOT_FOUND", "error.notFound");
        }
        if (!(await repos.projects.lockForTaskWrite(projectId))) {
          return fail<never>(404, "NOT_FOUND", "error.notFound");
        }
        const nowIso = deps.clock.now().toISOString();
        const saved = await repos.automation.save(
          {
            ...baseData,
            workspaceId: project.workspaceId,
            actor: delegate,
            delegation:
              !prior || !prior.enabled || stop || prior.actor !== delegate
                ? baseData.revision
                : prior.delegation,
            draflowWorkflowId,
            draflowRevision,
            draflowReviewDigest,
            httpGrantCheckedAt,
            createdAt: prior?.createdAt ?? nowIso,
            updatedAt: nowIso,
          },
          expected,
        );
        if (!saved) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId,
            eventType: "automation.rule.publish.denied",
            action: "automation." + op,
            outcome: "denied",
            actor,
            targetType: "rule",
            targetId: rule,
            reasonCode: "revision_conflict",
            payload: {
              rule,
              revision: expected,
              workflowId: draflowWorkflowId,
              draflowRevision,
              reviewDigest: draflowReviewDigest,
              driftKind: "revision_conflict",
            },
          });
          return fail<never>(409, "CONFLICT", "error.conflict", {
            details: { driftKind: "revision_conflict" },
          });
        }
        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId,
          eventType: "automation.rule." + op,
          action: "automation." + op,
          outcome: "succeeded",
          actor,
          targetType: "rule",
          targetId: rule,
          reasonCode: null,
          payload: {
            rule,
            delegate,
            revision: baseData.revision,
            enabled: baseData.enabled,
            ...(draflowWorkflowId ? { workflowId: draflowWorkflowId } : {}),
            ...(draflowRevision !== null ? { draflowRevision } : {}),
            ...(draflowReviewDigest ? { reviewDigest: draflowReviewDigest } : {}),
            ...(stop ? {} : { grantStatus: grantStatusAudit }),
          },
        });
        return {
          ok: true as const,
          data: {
            ...baseData,
            draflowWorkflowId,
            draflowRevision,
            draflowReviewDigest,
            httpGrantCheckedAt,
          },
        };
      });

      return committed;
    },

    async manualAutomation(
      actor: AuditActorContext,
      projectId: ProjectId,
      rule: string,
      id: TaskPublicId,
    ): Promise<WorkUseCaseResult<{ event: string }>> {
      return trackedUow.run(async (repos) => {
        if (!(await repos.projects.lockForTaskWrite(projectId)))
          return fail(404, "NOT_FOUND", "error.notFound");
        const task = await repos.tasks.findById(id, true);
        const resolved = task && (await resolveTaskEffectiveProject(repos, task));
        if (
          !task ||
          !resolved ||
          resolved.project.id !== projectId ||
          !canWriteProjectTasks(
            await resolveActorProjectRole(repos, actor.userId, resolved.project),
          )
        )
          return fail(404, "NOT_FOUND", "error.notFound");
        const sub = (await repos.automation.rules(projectId)).find(
          (r) => r.rule === rule && r.enabled && r.definition.when === "manual",
        );
        if (!sub) return fail(404, "NOT_FOUND", "error.notFound");
        const e = await appendOutbox(
          repos,
          {
            workspaceId: task.workspaceId,
            projectId,
            eventType: "task.manual",
            action: "automation.start",
            outcome: "succeeded",
            actor,
            targetType: "task",
            targetId: id,
            reasonCode: null,
            payload: {
              rule,
              taskVersion: task.version,
              statusId: task.statusId,
              assigneeId: task.assigneeId,
            },
          },
          sub,
        );
        return { ok: true, data: { event: e.eventId } };
      });
    },

    // Internal worker port; the queue's stored intent is authoritative. Stage 8.2 only prepares changes.
    async prepareAutomation(
      workspace: WorkspaceId,
      event: string,
      rule: string,
      run: string,
      projectId: ProjectId,
      revision: number,
    ) {
      return trackedUow.run(async (repos) => {
        const d = await repos.automation.intent(workspace, event, rule);
        if (!d || d.project !== projectId || d.revision !== revision)
          return { status: "denied" } as const;
        const { status, field, value, authorized } = await evaluate(repos, d);
        const p = d.proposal;
        if (await repos.automation.firstCheck(d, run, status))
          await appendOutbox(repos, {
            workspaceId: workspace,
            projectId: d.project,
            eventType: "automation." + status,
            action: "automation.prepare",
            outcome: authorized ? "succeeded" : "denied",
            actor: { userId: p.delegate, actorType: "user", channel: "automation" },
            targetType: "rule",
            targetId: rule,
            reasonCode: status === "prepared" ? null : status,
            payload: {
              origin: p.origin,
              delegate: p.delegate,
              rule,
              revision: d.revision,
              run,
              cause: event,
              ...(authorized && { taskId: p.task, field }),
            },
          });
        return status === "prepared"
          ? ({ status, field, value } as const)
          : ({ status } as const);
      });
    },

    async executeAutomation(
      workspace: WorkspaceId,
      event: string,
      rule: string,
      run: string,
      projectId: ProjectId,
      revision: number,
      probe = false,
      canStart: () => boolean = () => true,
    ) {
      return trackedUow.run(async (repos) => {
        await repos.automation.lockOperation(workspace, run);
        const d = await repos.automation.intent(workspace, event, rule);
        if (!d || d.project !== projectId || d.revision !== revision)
          return { status: "conflict" } as const;
        const { task, resolved, authorized, field, value, status } = await evaluate(repos, d);
        const def = d.proposal.definition;
        const input = JSON.stringify([
          workspace,
          projectId,
          event,
          rule,
          revision,
          d.proposal.task,
          d.proposal.version,
          d.proposal.delegate,
          d.proposal.delegation,
          field,
          value,
          def.apply === true,
          def.reversible === true,
          def.ifUnassigned === true,
        ]);
        const prior = await repos.automation.receipt(workspace, run);
        if (prior) {
          if (prior.input !== input) return { status: "conflict" } as const;
          if (
            !resolved ||
            resolved.project.id !== projectId ||
            !canReadProject(
              await resolveActorProjectRole(repos, d.proposal.delegate, resolved.project),
            )
          )
            return { status: "denied" } as const;
          return { status: prior.status };
        }
        if (!def.apply) return { status } as { status: "prepared" | "skipped" | "denied" };
        const known =
          (await repos.automation.confirmed(workspace, event, rule)) ??
          (await repos.automation.operationRun(event, rule));
        if (known && known !== run) return { status: "conflict" } as const;
        if (!canStart()) return { status: "canceled" } as const;
        if (probe) {
          if (await repos.automation.firstCheck(d, run, "review"))
            await appendOutbox(repos, {
              workspaceId: workspace,
              projectId,
              eventType: "automation.review",
              action: "automation.lookup",
              outcome: "succeeded",
              actor: {
                userId: d.proposal.delegate,
                actorType: "user",
                channel: "automation",
              },
              targetType: "task",
              targetId: d.proposal.task,
              reasonCode: "receipt-unconfirmed",
              payload: { rule, run, revision, cause: event, origin: d.proposal.origin },
            });
          return { status: "review" } as const;
        }
        const outcome =
          !authorized || !task
            ? "denied"
            : status === "skipped" || task[field] === value
              ? "skipped"
              : "applied";
        const version =
          outcome === "applied"
            ? await change(repos, d, task!, field, value, run, false)
            : (task?.version ?? 0);
        const receipt: EffectReceipt = {
          input,
          workspace,
          project: projectId,
          run,
          event,
          rule,
          revision,
          task: d.proposal.task,
          field,
          before: authorized ? task![field] : null,
          after: authorized ? value : null,
          version,
          status: outcome,
          decision: null,
          reason:
            outcome === "denied"
              ? "permission"
              : status === "skipped"
                ? "stale-or-condition"
                : outcome === "skipped"
                  ? "unchanged"
                  : "applied",
        };
        await repos.automation.record(receipt);
        await appendOutbox(repos, {
          workspaceId: workspace,
          projectId,
          eventType: "automation." + outcome,
          action: "automation.execute",
          outcome: outcome === "denied" ? "denied" : "succeeded",
          actor: { userId: d.proposal.delegate, actorType: "user", channel: "automation" },
          targetType: "task",
          targetId: d.proposal.task,
          reasonCode: receipt.reason,
          payload: { rule, run, revision, cause: event, origin: d.proposal.origin },
        });
        return { status: outcome };
      });
    },

    async automationOptions(actor: AuditActorContext, projectId: ProjectId) {
      return trackedUow.run(async (repos) => {
        const project = await repos.projects.findById(projectId);
        const role = project && (await resolveActorProjectRole(repos, actor.userId, project));
        if (!project || !canReadProject(role))
          return fail(404, "NOT_FOUND", "error.notFound");
        const members = [];
        for (const u of await repos.automation.members(project.workspaceId))
          if (canReadProject(await resolveActorProjectRole(repos, u.id, project)))
            members.push(u);
        const rules = (await repos.automation.rules(projectId)).map((r) => ({
          rule: r.rule,
          revision: r.revision,
          enabled: r.enabled,
          ...(r.draflowWorkflowId !== undefined
            ? { draflowWorkflowId: r.draflowWorkflowId }
            : {}),
          ...(r.draflowRevision !== undefined
            ? { draflowRevision: r.draflowRevision }
            : {}),
          ...(r.httpGrantCheckedAt !== undefined
            ? { httpGrantCheckedAt: r.httpGrantCheckedAt }
            : {}),
        }));
        const canManage = canManageProject(role);
        const operatorConsoleUrl =
          canManage && deps.draflowPublication?.buildOperatorConsoleUrl
            ? deps.draflowPublication.buildOperatorConsoleUrl({
                workspaceId: project.workspaceId,
              })
            : undefined;
        return {
          ok: true as const,
          data: {
            project: project.name,
            workspaceId: project.workspaceId,
            manage: canManage,
            draflowConnected: Boolean(deps.draflowPublication),
            ...(operatorConsoleUrl ? { operatorConsole: operatorConsoleUrl } : {}),
            members,
            rules,
            statuses: (await repos.statuses.listByProject(projectId)).map((s) => ({
              id: s.id,
              name: s.name,
            })),
            tasks: (await collectProjectTasksInTx(repos, projectId)).map((t) => ({
              id: t.id,
              name: t.title,
            })),
          },
        };
      });
    },
    async simulateAutomation(
      actor: AuditActorContext,
      projectId: ProjectId,
      rule: string,
      id: TaskPublicId,
      input: unknown,
    ) {
      return trackedUow.run(async (repos) => {
        if (!(await repos.projects.lockForTaskWrite(projectId)))
          return fail(404, "NOT_FOUND", "error.notFound");
        const task = await repos.tasks.findById(id, true),
          pr = task && (await resolveTaskEffectiveProject(repos, task))?.project;
        if (
          !task ||
          !pr ||
          pr.id !== projectId ||
          !actor.userId ||
          !canManageProject(await resolveActorProjectRole(repos, actor.userId, pr))
        )
          return fail(404, "NOT_FOUND", "error.notFound");
        const def = parseRule(input);
        if (!def || !(await validCandidates(repos, pr, def)))
          return fail(400, "VALIDATION_ERROR", "error.validation");
        const fields = { statusId: task.statusId, assigneeId: task.assigneeId };
        const sample =
          def.when === "manual"
            ? {
                eventType: "task.manual",
                payload: { rule, ...fields, taskVersion: task.version },
              }
            : (
                await repos.automation.events(
                  projectId,
                  id,
                  undefined,
                  def.when === "task.created" ? "task.created" : "task.updated",
                )
              )[0];
        if (!sample || !matchesTrigger(def, rule, sample.eventType, sample.payload))
          return {
            ok: true as const,
            data: {
              task: task.title,
              field: def.action.field,
              before: task[def.action.field],
              after: task[def.action.field],
              status: "skipped",
              reason: "trigger-or-condition",
            },
          };
        const sub: Subscription = {
          project: projectId,
          rule,
          enabled: true,
          revision: 1,
          delegation: 1,
          actor: actor.userId,
          definition: def,
        };
        const sampleFields = (("after" in sample.payload ? sample.payload.after : null) ??
          sample.payload) as typeof fields;
        const proposal = {
          task: id,
          version: Number(sample.payload.taskVersion),
          fields: sampleFields,
          origin: actor.userId,
          delegate: actor.userId,
          delegation: 1,
          definition: def,
          ancestry: [],
          cause: null,
        };
        const result = await evaluate(
          repos,
          {
            organization: pr.workspaceId,
            project: projectId,
            event: "sample",
            rule,
            revision: 1,
            proposal,
          },
          sub,
        );
        const field = result.field;
        if (!result.authorized)
          return {
            ok: true as const,
            data: { task: task.title, status: "denied", reason: "permission" },
          };
        const before = task[field],
          after = result.value;
        return {
          ok: true as const,
          data: {
            task: task.title,
            field,
            before,
            after: result.status === "prepared" ? after : before,
            status:
              result.status === "prepared" && before === after ? "skipped" : result.status,
            reason:
              result.status === "skipped"
                ? "stale-or-condition"
                : before === after
                  ? "unchanged"
                  : "eligible",
          },
        };
      });
    },
    async automationHistory(
      actor: AuditActorContext,
      projectId: ProjectId,
      taskId?: TaskPublicId,
      rule?: string,
    ) {
      return trackedUow.run(async (repos) => {
        const pr = await repos.projects.findById(projectId);
        const role = pr && (await resolveActorProjectRole(repos, actor.userId, pr));
        if (!pr || !canReadProject(role)) return fail(404, "NOT_FOUND", "error.notFound");
        const entries = [];
        for (const e of await repos.automation.events(projectId, taskId, rule)) {
          if (e.targetType === "task") {
            const t = await repos.tasks.findById(e.targetId as TaskPublicId);
            if (!t || (await resolveTaskEffectiveProject(repos, t))?.project.id !== projectId)
              continue;
          }
          const run = typeof e.payload.run === "string" ? e.payload.run : null;
          const receipt = run && (await repos.automation.receipt(pr.workspaceId, run));
          let actions: string[] = [];
          if (
            canManageProject(role) &&
            receipt &&
            receipt.status === "applied" &&
            !receipt.decision &&
            e.eventType === "automation.applied"
          ) {
            const d = await repos.automation.intent(
              pr.workspaceId,
              receipt.event,
              receipt.rule,
            );
            if (d) {
              const current = await evaluate(repos, d);
              if (current.authorized) {
                actions = ["keep"];
                if (
                  d.proposal.definition.reversible &&
                  current.task?.version === receipt.version &&
                  (await allowedValue(repos, pr, receipt.field, receipt.before))
                )
                  actions.push("undo");
              }
            }
          }
          entries.push({
            event: e.eventType,
            task: e.targetType === "task" ? e.targetId : null,
            rule: e.payload.rule ?? (e.targetType === "rule" ? e.targetId : null),
            revision: e.payload.revision ?? null,
            at: e.occurredAt,
            channel: e.channel,
            actor: e.actorUserId,
            origin: e.payload.origin ?? null,
            run,
            reason: e.reasonCode,
            decision: receipt ? receipt.decision : null,
            actions,
          });
        }
        for (const { delivery: d, run, reason, at } of await repos.automation.routed(
          projectId,
          taskId,
          rule,
        )) {
          if (!d.proposal.definition.apply || entries.some((e) => run && e.run === run))
            continue;
          const task = await repos.tasks.findById(d.proposal.task);
          if (
            !task ||
            (await resolveTaskEffectiveProject(repos, task))?.project.id !== projectId
          )
            continue;
          entries.push({
            event: reason ? "automation.skipped" : "automation.pending",
            task: task.id,
            rule: d.rule,
            revision: d.revision,
            at,
            channel: "automation",
            actor: d.proposal.delegate,
            origin: d.proposal.origin,
            run,
            reason: reason ?? "pending",
            decision: null,
            actions: [],
          });
        }
        entries.sort((a, b) => b.at.localeCompare(a.at));
        return { ok: true as const, data: { entries } };
      });
    },

    async decideAutomation(
      actor: AuditActorContext,
      project: ProjectId,
      rule: string,
      run: string,
      decision: "keep" | "undo",
    ) {
      return trackedUow.run(async (repos) => {
        const pr = await repos.projects.findById(project);
        if (!pr || !canManageProject(await resolveActorProjectRole(repos, actor.userId, pr)))
          return fail(404, "NOT_FOUND", "error.notFound");
        const effect = await repos.automation.receipt(pr.workspaceId, run);
        if (
          !effect ||
          effect.project !== project ||
          effect.rule !== rule ||
          effect.status !== "applied"
        )
          return fail(404, "NOT_FOUND", "error.notFound");
        const d = await repos.automation.intent(pr.workspaceId, effect.event, rule);
        if (!d) return fail(404, "NOT_FOUND", "error.notFound");
        const { task, authorized } = await evaluate(repos, d);
        if (!authorized || !task) return fail(403, "FORBIDDEN", "error.forbidden");
        const current = await repos.automation.receipt(pr.workspaceId, run);
        if (current?.decision === decision) return { ok: true as const, data: { decision } };
        if (
          current?.decision ||
          (decision === "undo" &&
            (!d.proposal.definition.reversible ||
              task.version !== effect.version ||
              task[effect.field] !== effect.after ||
              !(await allowedValue(repos, pr, effect.field, effect.before))))
        )
          return fail(409, "CONFLICT", "error.conflict");
        if (!(await repos.automation.decide(pr.workspaceId, run, decision)))
          return fail(409, "CONFLICT", "error.conflict");
        if (decision === "undo")
          await change(repos, d, task, effect.field, effect.before, run, true);
        await appendOutbox(repos, {
          workspaceId: pr.workspaceId,
          projectId: project,
          eventType: "automation." + decision,
          action: "automation.decide",
          outcome: "succeeded",
          actor,
          targetType: "task",
          targetId: task.id,
          reasonCode: null,
          payload: { rule, run, revision: d.revision, decision },
        });
        return { ok: true as const, data: { decision } };
      });
    },
  };
}
