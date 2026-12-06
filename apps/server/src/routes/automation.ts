import type { Hono, MiddlewareHandler } from "hono";
import type { createWorkUseCases } from "@prood/application";
import { isValidEntityId } from "@prood/domain";
import {
  errorBody,
  hasJsonContentType,
  parseJsonBody,
  type AppEnv,
  type createActorResolver,
} from "../middleware.js";

export interface AutomationRouteDeps {
  workUseCases: ReturnType<typeof createWorkUseCases> | null;
  operatorConsole?: string;
  requireSessionWithCore: MiddlewareHandler<AppEnv>;
  resolveActorOrRespond: ReturnType<typeof createActorResolver>;
  rateLimit?: MiddlewareHandler<AppEnv>;
}

export function registerAutomationRoutes(
  app: Hono<AppEnv>,
  deps: AutomationRouteDeps,
): void {
  const { workUseCases, requireSessionWithCore, resolveActorOrRespond } = deps;
  const applyRateLimit: MiddlewareHandler<AppEnv> =
    deps.rateLimit ?? (async (_c, next) => next());

  app.post(
    "/api/v1/projects/:projectId/automation/:rule",
    async (c, next) => {
      c.header("Cache-Control", "no-store");
      if (!hasJsonContentType(c)) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      return next();
    },
    requireSessionWithCore,
    applyRateLimit,
    async (c) => {
      if (!workUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const project = c.req.param("projectId");
      const rule = c.req.param("rule");
      const body = await parseJsonBody<Record<string, unknown>>(c);
      if (!isValidEntityId("prj", project) || !body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      if (
        body.op === "options" ||
        body.op === "history" ||
        body.op === "simulate" ||
        body.op === "keep" ||
        body.op === "undo"
      ) {
        if (
          body.task !== undefined &&
          (typeof body.task !== "string" || !isValidEntityId("tsk", body.task))
        ) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        const task =
          typeof body.task === "string" && isValidEntityId("tsk", body.task)
            ? body.task
            : undefined;
        const response =
          body.op === "options"
            ? await workUseCases.automationOptions(actor.actor, project)
            : body.op === "history"
              ? await workUseCases.automationHistory(
                  actor.actor,
                  project,
                  task,
                  task || body.allRules === true ? undefined : rule,
                )
              : body.op === "simulate" && task
                ? await workUseCases.simulateAutomation(
                    actor.actor,
                    project,
                    rule,
                    task,
                    body.definition,
                  )
                : (body.op === "undo" || body.op === "keep") &&
                    typeof body.run === "string"
                  ? await workUseCases.decideAutomation(
                      actor.actor,
                      project,
                      rule,
                      body.run,
                      body.op,
                    )
                  : null;
        if (!response) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        if (!response.ok) {
          return c.json(
            errorBody(response.code, response.messageKey, {
              currentVersion: response.currentVersion,
              details: response.details,
            }),
            response.status,
          );
        }
        if (
          body.op === "options" &&
          deps.operatorConsole &&
          response.data &&
          typeof response.data === "object" &&
          "manage" in response.data &&
          response.data.manage
        ) {
          return c.json({
            ...response.data,
            operatorConsole:
              "operatorConsole" in response.data &&
              typeof response.data.operatorConsole === "string"
                ? response.data.operatorConsole
                : deps.operatorConsole,
          });
        }
        return c.json(response.data);
      }
      const result =
        body.op === "start" &&
        typeof body.task === "string" &&
        isValidEntityId("tsk", body.task)
          ? await workUseCases.manualAutomation(
              actor.actor,
              project,
              rule,
              body.task,
            )
          : await workUseCases.manageAutomation(
              actor.actor,
              project,
              rule,
              body,
            );
      if (!result.ok) {
        return c.json(
          errorBody(result.code, result.messageKey, {
            currentVersion: result.currentVersion,
            details: result.details,
          }),
          result.status,
        );
      }
      return c.json(result.data);
    },
  );
}
