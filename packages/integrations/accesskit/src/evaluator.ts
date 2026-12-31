import {
  authorize,
  type CompiledPolicy,
  type Rule,
  type RuleMatchProvider,
} from "@accesskit-js/core";
import { createCaslProvider } from "@accesskit-js/provider-casl";
import type {
  AccessKitEntryPointStatsDto,
  AccessKitMismatchEntryDto,
  AccessKitMode,
} from "@prood/contracts";
import type {
  AuthorizationEvaluatorPort,
  AuthzEvaluationInput,
  AuthzEvaluationResult,
  AuthzResourceType,
} from "@prood/application";
import {
  compileProodResourcePolicy,
  type BuildProodPolicyOptions,
} from "./catalog-and-policy.js";

const VALID_MODES = new Set<AccessKitMode>(["off", "shadow", "dual"]);
const MAX_RECENT_MISMATCHES = 50;

export function resolveAccessKitModeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): AccessKitMode {
  const raw = env.PROOD_ACCESSKIT_MODE?.trim().toLowerCase();
  if (!raw) {
    return "off";
  }
  if (!VALID_MODES.has(raw as AccessKitMode)) {
    throw new Error(
      `Invalid PROOD_ACCESSKIT_MODE "${raw}": expected "off", "shadow", or "dual"`,
    );
  }
  return raw as AccessKitMode;
}

export interface ProodAccessKitEvaluatorOptions {
  mode?: AccessKitMode;
  policyRevision?: number;
  extraDeniesForWorkspace?: (workspaceId: string) => readonly Rule[];
  providerOverride?: RuleMatchProvider;
  onMismatch?: (entry: AccessKitMismatchEntryDto) => void;
  clock?: () => Date;
}

function sanitizeOpaqueToken(value: string, fallback: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length > 0 &&
    trimmed.length <= 256 &&
    /^[\x21-\x7e]+$/.test(trimmed)
  ) {
    return trimmed;
  }
  return fallback;
}

export function createProodAccessKitEvaluator(
  options: ProodAccessKitEvaluatorOptions = {},
): AuthorizationEvaluatorPort {
  let mode: AccessKitMode = options.mode ?? "off";
  const provider = options.providerOverride ?? createCaslProvider();
  const cache = new Map<string, CompiledPolicy>();
  const revision = options.policyRevision ?? 1;
  const nowFn = options.clock ?? (() => new Date());

  let evaluated = 0;
  let matched = 0;
  let mismatches = 0;
  let errors = 0;
  const byEntryPoint: Record<string, AccessKitEntryPointStatsDto> = {};
  const recentMismatches: AccessKitMismatchEntryDto[] = [];

  // Pre-compile a baseline sample policy so getStatus() exposes verified policy/catalog/provider refs even before first request.
  const baseline = compileProodResourcePolicy("wks_baseline", "task", {
    revision,
    provider,
  }).compiled;
  let lastPolicyRef: {
    id: string;
    revision: number;
    digest: string;
    semanticsVersion: string;
  } = { ...baseline.policyRef };

  function getCompiledPolicy(
    workspaceId: string,
    resourceType: AuthzResourceType,
  ): CompiledPolicy {
    const extraDenies = options.extraDeniesForWorkspace?.(workspaceId);
    const cacheKey = `${workspaceId}:${resourceType}:${revision}:${extraDenies?.length ?? 0}`;
    const existing = cache.get(cacheKey);
    if (existing && (!extraDenies || extraDenies.length === 0)) {
      return existing;
    }
    const buildOpts: BuildProodPolicyOptions & {
      provider?: RuleMatchProvider;
    } = {
      revision,
      provider,
      ...(extraDenies ? { extraDenies } : {}),
    };
    const { compiled } = compileProodResourcePolicy(
      workspaceId,
      resourceType,
      buildOpts,
    );
    if (!extraDenies || extraDenies.length === 0) {
      cache.set(cacheKey, compiled);
    }
    return compiled;
  }

  function recordEntryPoint(
    entryPoint: string,
    isMatch: boolean,
    isError: boolean,
  ): void {
    const current = byEntryPoint[entryPoint] ?? {
      evaluated: 0,
      matched: 0,
      mismatches: 0,
      errors: 0,
    };
    current.evaluated += 1;
    if (isMatch) current.matched += 1;
    else current.mismatches += 1;
    if (isError) current.errors += 1;
    byEntryPoint[entryPoint] = current;
  }

  return {
    getMode(): AccessKitMode {
      return mode;
    },

    setMode(nextMode: AccessKitMode): void {
      if (!VALID_MODES.has(nextMode)) {
        throw new Error(`Invalid AccessKit mode: ${String(nextMode)}`);
      }
      mode = nextMode;
    },

    onMismatch: options.onMismatch,

    resetStats(): void {
      evaluated = 0;
      matched = 0;
      mismatches = 0;
      errors = 0;
      for (const k of Object.keys(byEntryPoint)) {
        delete byEntryPoint[k];
      }
      recentMismatches.length = 0;
    },

    evaluate(input: AuthzEvaluationInput): AuthzEvaluationResult {
      if (mode === "off") {
        return {
          allowed: input.legacyAllowed,
          mode: "off",
          matched: true,
          deniedByDualEnforcement: false,
        };
      }

      const compiled = getCompiledPolicy(input.workspaceId, input.resourceType);
      lastPolicyRef = { ...compiled.policyRef };

      const roles: string[] = [];
      if (input.workspaceRole) {
        roles.push(`ws_${input.workspaceRole}`);
      }
      if (input.projectMembershipRole) {
        roles.push(`prj_${input.projectMembershipRole}`);
      }

      const decision = authorize(compiled, {
        principal: {
          id: sanitizeOpaqueToken(input.actorUserId ?? "anonymous", "anonymous"),
          kind: input.actorType === "human" ? "human" : "service",
          tenantId: sanitizeOpaqueToken(input.workspaceId, "wks_invalid"),
          active: input.actorActive && input.actorUserId !== null,
          membershipActive: input.workspaceRole !== null,
          roles,
          accessEpoch: sanitizeOpaqueToken(input.accessEpoch, "epoch_invalid"),
        },
        resource: {
          type: input.resourceType,
          id: sanitizeOpaqueToken(input.resourceId, "res_unknown"),
          tenantId: sanitizeOpaqueToken(input.workspaceId, "wks_invalid"),
          version: sanitizeOpaqueToken(input.resourceVersion ?? "1", "1"),
          attributes: {
            visibility: input.projectVisibility,
            archived: input.projectArchived,
            deleted: input.projectDeleted,
            hasProjectMembership: input.projectMembershipRole !== null,
          },
        },
        action: input.action,
        expectedAccessEpoch: sanitizeOpaqueToken(
          input.expectedAccessEpoch,
          "epoch_invalid",
        ),
      });

      const akAllowed = decision.outcome === "allow";
      const isError = decision.outcome === "error";
      const isMatch = akAllowed === input.legacyAllowed;
      const reasonCode =
        decision.outcome === "allow" ? "ALLOW" : decision.reasonCode;

      evaluated += 1;
      if (isMatch) {
        matched += 1;
      } else {
        mismatches += 1;
        const mismatchEntry: AccessKitMismatchEntryDto = {
          timestamp: nowFn().toISOString(),
          entryPoint: input.entryPoint,
          action: input.action,
          resourceType: input.resourceType,
          legacyAllowed: input.legacyAllowed,
          accessKitOutcome: decision.outcome,
          reasonCode,
          policyRevision: compiled.policyRef.revision,
        };
        recentMismatches.push(mismatchEntry);
        if (recentMismatches.length > MAX_RECENT_MISMATCHES) {
          recentMismatches.shift();
        }
        options.onMismatch?.(mismatchEntry);
      }
      if (isError) {
        errors += 1;
      }
      recordEntryPoint(input.entryPoint, isMatch, isError);

      const finalAllowed =
        mode === "dual" ? input.legacyAllowed && akAllowed : input.legacyAllowed;

      return {
        allowed: finalAllowed,
        mode,
        matched: isMatch,
        accessKitOutcome: decision.outcome,
        reasonCode,
        policyRef: {
          id: compiled.policyRef.id,
          revision: compiled.policyRef.revision,
          digest: compiled.policyRef.digest,
        },
        deniedByDualEnforcement:
          mode === "dual" && input.legacyAllowed && !akAllowed,
      };
    },

    getStatus() {
      return {
        mode,
        policyRef: { ...lastPolicyRef },
        catalogRef: { ...baseline.catalogRef },
        providerVersion: baseline.providerVersion,
        stats: {
          evaluated,
          matched,
          mismatches,
          errors,
          byEntryPoint: { ...byEntryPoint },
          recentMismatches: [...recentMismatches],
        },
      };
    },
  };
}

export function createProodAccessKitEvaluatorFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): AuthorizationEvaluatorPort {
  return createProodAccessKitEvaluator({
    mode: resolveAccessKitModeFromEnv(env),
  });
}
