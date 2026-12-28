import { describe, expect, it } from "vitest";
import {
  canManageProject,
  canReadProject,
  canWriteProjectTasks,
  resolveEffectiveProjectRole,
  type ProjectRole,
  type WorkspaceRole,
} from "@prood/domain";
import {
  compileProodResourcePolicy,
  createProodAccessKitEvaluator,
  PROOD_ACCESSKIT_ALL_ACTIONS,
  PROOD_ACCESSKIT_CATALOG,
  PROOD_ACCESSKIT_RESOURCE_TYPES,
  resolveAccessKitModeFromEnv,
  type RuleMatchProvider,
} from "@prood/integration-accesskit";

describe("Stage 5B PR 37 Unit: AccessKit I3-02 Policy, Evaluator & Rollback", () => {
  it("compiles bounded strict/1 policies for every registered resourceType with hardProhibitedFields intact", () => {
    for (const resourceType of PROOD_ACCESSKIT_RESOURCE_TYPES) {
      const { compiled, policy } = compileProodResourcePolicy(
        "wks_01m00000000000000000000001",
        resourceType,
      );
      expect(compiled.tenantId).toBe("wks_01m00000000000000000000001");
      expect(compiled.policyRef.semanticsVersion).toBe("strict/1");
      expect(policy.grants.length + policy.mandatoryDenies.length).toBeLessThan(
        256,
      );

      const rtCatalog = PROOD_ACCESSKIT_CATALOG.resourceTypes.find(
        (rt) => rt.type === resourceType,
      );
      expect(rtCatalog?.hardProhibitedFields).toEqual([
        "passwordHash",
        "apiKeyCiphertext",
        "tokenHash",
        "secret",
      ]);
    }
  });

  it("matches Prood legacy role/visibility resolution across the full matrix with zero mismatches", () => {
    const evaluator = createProodAccessKitEvaluator({ mode: "shadow" });
    const wsRoles: Array<WorkspaceRole | null> = [
      "admin",
      "member",
      "viewer",
      null,
    ];
    const prjRoles: Array<ProjectRole | null> = [
      "admin",
      "member",
      "viewer",
      null,
    ];
    const visibilities: Array<"workspace" | "private"> = [
      "workspace",
      "private",
    ];
    const deletedStates = [false, true] as const;

    for (const workspaceRole of wsRoles) {
      for (const projectMembershipRole of prjRoles) {
        for (const projectVisibility of visibilities) {
          for (const projectDeleted of deletedStates) {
            const effectiveRole = resolveEffectiveProjectRole({
              workspaceRole,
              projectVisibility,
              projectMembershipRole,
            });
            for (const resourceType of ["project", "task"] as const) {
              for (const action of PROOD_ACCESSKIT_ALL_ACTIONS) {
                let legacyAllowed = false;
                if (!projectDeleted) {
                  if (
                    action === "read" ||
                    action === "list" ||
                    action === "search" ||
                    action === "aggregate" ||
                    action === "export"
                  ) {
                    legacyAllowed = canReadProject(effectiveRole);
                  } else if (
                    action === "admin" ||
                    (resourceType === "project" && action === "delete")
                  ) {
                    legacyAllowed = canManageProject(effectiveRole);
                  } else {
                    legacyAllowed = canWriteProjectTasks(effectiveRole);
                  }
                }

                const res = evaluator.evaluate({
                  entryPoint: "web",
                  action,
                  resourceType,
                  resourceId: `${resourceType}_1`,
                  workspaceId: "wks_01m00000000000000000000001",
                  projectVisibility,
                  projectArchived: false,
                  projectDeleted,
                  actorUserId: "usr_01m00000000000000000000001",
                  actorType: "human",
                  actorActive: true,
                  workspaceRole,
                  projectMembershipRole,
                  effectiveRole,
                  accessEpoch: "v1:epoch",
                  expectedAccessEpoch: "v1:epoch",
                  legacyAllowed,
                });

                expect(
                  res.matched,
                  `Mismatch for wsRole=${String(workspaceRole)} prjRole=${String(projectMembershipRole)} vis=${projectVisibility} deleted=${String(projectDeleted)} type=${resourceType} action=${action} legacy=${String(legacyAllowed)} ak=${String(res.accessKitOutcome)} (${String(res.reasonCode)})`,
                ).toBe(true);
                expect(res.allowed).toBe(legacyAllowed);
              }
            }
          }
        }
      }
    }

    const status = evaluator.getStatus();
    expect(status.mode).toBe("shadow");
    expect(status.stats.evaluated).toBeGreaterThan(0);
    expect(status.stats.mismatches).toBe(0);
    expect(status.stats.errors).toBe(0);
  });

  it("requires an active actor, membership and a registered action for every dual policy", () => {
    const evaluator = createProodAccessKitEvaluator({ mode: "dual" });
    for (const resourceType of PROOD_ACCESSKIT_RESOURCE_TYPES) {
      const input = {
        entryPoint: "web", resourceType, resourceId: "resource_1", action: "read",
        workspaceId: "wks_1", projectVisibility: "workspace", projectArchived: false,
        projectDeleted: false, actorUserId: "usr_1", actorType: "human", actorActive: true,
        workspaceRole: "admin", projectMembershipRole: null, effectiveRole: "admin",
        accessEpoch: "v1:current", expectedAccessEpoch: "v1:current", legacyAllowed: true,
      } as const;
      expect(evaluator.evaluate(input).allowed, resourceType).toBe(true);
      for (const change of [
        { actorUserId: null }, { actorActive: false },
        { workspaceRole: null, effectiveRole: null },
        // Simulate an action outside the compile-time catalog at the adapter boundary.
        { action: "unregistered" as never },
      ]) {
        expect(evaluator.evaluate({ ...input, ...change }).allowed, resourceType).toBe(false);
      }
    }
  });

  it("enforces fail-closed AND semantics in dual mode (STALE_CONTEXT, MANDATORY_DENY, provider errors) and supports rollback to off", () => {
    const evaluator = createProodAccessKitEvaluator({
      mode: "dual",
      extraDeniesForWorkspace: () => [
        {
          id: "deny_custom_write",
          principalKinds: ["human", "service"],
          roles: [],
          action: "write",
          subjectType: "task",
          conditions: [],
        },
      ],
    });

    // 1. Stale epoch -> denied even when legacyAllowed === true
    const stale = evaluator.evaluate({
      entryPoint: "mcp",
      action: "read",
      resourceType: "task",
      resourceId: "tsk_1",
      workspaceId: "wks_1",
      projectVisibility: "workspace",
      projectArchived: false,
      projectDeleted: false,
      actorUserId: "usr_1",
      actorType: "human",
      actorActive: true,
      workspaceRole: "member",
      projectMembershipRole: null,
      effectiveRole: "member",
      accessEpoch: "v1:member:none:1",
      expectedAccessEpoch: "v1:old_epoch",
      legacyAllowed: true,
    });
    expect(stale.allowed).toBe(false);
    expect(stale.deniedByDualEnforcement).toBe(true);
    expect(stale.reasonCode).toBe("STALE_CONTEXT");

    // 2. Mandatory deny -> denied even when legacyAllowed === true
    const denied = evaluator.evaluate({
      entryPoint: "web",
      action: "write",
      resourceType: "task",
      resourceId: "tsk_1",
      workspaceId: "wks_1",
      projectVisibility: "workspace",
      projectArchived: false,
      projectDeleted: false,
      actorUserId: "usr_1",
      actorType: "human",
      actorActive: true,
      workspaceRole: "member",
      projectMembershipRole: null,
      effectiveRole: "member",
      accessEpoch: "v1:member:none:1",
      expectedAccessEpoch: "v1:member:none:1",
      legacyAllowed: true,
    });
    expect(denied.allowed).toBe(false);
    expect(denied.deniedByDualEnforcement).toBe(true);
    expect(denied.reasonCode).toBe("MANDATORY_DENY");

    // 3. Rollback to off -> legacyAllowed passes without evaluation errors
    evaluator.setMode?.("off");
    const rolledBack = evaluator.evaluate({
      entryPoint: "web",
      action: "write",
      resourceType: "task",
      resourceId: "tsk_1",
      workspaceId: "wks_1",
      projectVisibility: "workspace",
      projectArchived: false,
      projectDeleted: false,
      actorUserId: "usr_1",
      actorType: "human",
      actorActive: true,
      workspaceRole: "member",
      projectMembershipRole: null,
      effectiveRole: "member",
      accessEpoch: "v1:member:none:1",
      expectedAccessEpoch: "v1:member:none:1",
      legacyAllowed: true,
    });
    expect(rolledBack.allowed).toBe(true);
    expect(rolledBack.deniedByDualEnforcement).toBe(false);

    // 4. Provider error fail-closed in dual mode
    const brokenProvider: RuleMatchProvider = {
      version: "broken@1.0.0",
      prepare: () => ({ status: "ok", handle: {} }),
      matchRules: () => ({ status: "error", code: "provider_error" }),
    };
    const brokenEval = createProodAccessKitEvaluator({
      mode: "dual",
      providerOverride: brokenProvider,
    });
    const errored = brokenEval.evaluate({
      entryPoint: "api",
      action: "read",
      resourceType: "project",
      resourceId: "prj_1",
      workspaceId: "wks_1",
      projectVisibility: "workspace",
      projectArchived: false,
      projectDeleted: false,
      actorUserId: "usr_1",
      actorType: "human",
      actorActive: true,
      workspaceRole: "member",
      projectMembershipRole: null,
      effectiveRole: "member",
      accessEpoch: "v1:member:none:1",
      expectedAccessEpoch: "v1:member:none:1",
      legacyAllowed: true,
    });
    expect(errored.allowed).toBe(false);
    expect(errored.deniedByDualEnforcement).toBe(true);
    expect(errored.accessKitOutcome).toBe("error");
    expect(brokenEval.getStatus().stats.errors).toBe(1);
  });

  it("validates PROOD_ACCESSKIT_MODE strictly and records bounded zero-PII mismatch entries", () => {
    expect(resolveAccessKitModeFromEnv({})).toBe("off");
    expect(resolveAccessKitModeFromEnv({ PROOD_ACCESSKIT_MODE: "SHADOW" })).toBe(
      "shadow",
    );
    expect(resolveAccessKitModeFromEnv({ PROOD_ACCESSKIT_MODE: "dual" })).toBe(
      "dual",
    );
    expect(() =>
      resolveAccessKitModeFromEnv({ PROOD_ACCESSKIT_MODE: "permissive" }),
    ).toThrow(/Invalid PROOD_ACCESSKIT_MODE/);

    const evaluator = createProodAccessKitEvaluator({ mode: "shadow" });
    for (let i = 0; i < 60; i += 1) {
      evaluator.evaluate({
        entryPoint: "list",
        action: "write",
        resourceType: "task",
        resourceId: `tsk_${i}`,
        workspaceId: "wks_secret_tenant",
        projectVisibility: "workspace",
        projectArchived: false,
        projectDeleted: false,
        actorUserId: "usr_secret_actor",
        actorType: "human",
        actorActive: true,
        workspaceRole: "viewer",
        projectMembershipRole: null,
        effectiveRole: "viewer",
        accessEpoch: "e1",
        expectedAccessEpoch: "e1",
        // Deliberately invert legacyAllowed to exercise bounded mismatch ring buffer
        legacyAllowed: true,
      });
    }
    const status = evaluator.getStatus();
    expect(status.stats.mismatches).toBe(60);
    expect(status.stats.recentMismatches).toHaveLength(50);
    const serialized = JSON.stringify(status.stats.recentMismatches);
    expect(serialized).not.toContain("usr_secret_actor");
    expect(serialized).not.toContain("wks_secret_tenant");
  });

  it("restricts audit_log AccessKit resource policy to ws_admin and prj_admin only (Hardening-5Ba)", () => {
    const evaluator = createProodAccessKitEvaluator({ mode: "dual" });
    const check = (
      action: "read" | "list" | "export" | "write" | "delete" | "admin",
      wsRole: WorkspaceRole,
      pmRole: ProjectRole | null,
      legacyAllowed: boolean,
    ) =>
      evaluator.evaluate({
        entryPoint: "api",
        action,
        resourceType: "audit_log",
        resourceId: "prj_1",
        workspaceId: "wks_audit",
        projectVisibility: "workspace",
        projectArchived: false,
        projectDeleted: false,
        actorUserId: "usr_actor",
        actorType: "human",
        actorActive: true,
        workspaceRole: wsRole,
        projectMembershipRole: pmRole,
        effectiveRole: resolveEffectiveProjectRole({
          workspaceRole: wsRole,
          projectVisibility: "workspace",
          projectMembershipRole: pmRole,
        }),
        accessEpoch: `v1:${wsRole}:${pmRole ?? "none"}:1`,
        expectedAccessEpoch: `v1:${wsRole}:${pmRole ?? "none"}:1`,
        legacyAllowed,
      });

    for (const action of ["read", "list", "export", "write", "delete"] as const) {
      expect(check(action, "member", null, true).allowed).toBe(false);
      expect(check(action, "viewer", null, true).allowed).toBe(false);
      expect(check(action, "member", "member", true).allowed).toBe(false);
      expect(check(action, "member", "viewer", true).allowed).toBe(false);
    }

    expect(check("read", "member", "admin", true).allowed).toBe(true);
    expect(check("export", "member", "admin", true).allowed).toBe(true);
    expect(check("read", "admin", null, true).allowed).toBe(true);
    expect(check("export", "admin", null, true).allowed).toBe(true);
  });
});
