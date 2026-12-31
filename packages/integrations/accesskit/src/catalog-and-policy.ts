import { createHash } from "node:crypto";
import {
  compilePolicy,
  type CatalogDefinition,
  type CompiledPolicy,
  type Grant,
  type PolicyDefinition,
  type Rule,
  type RuleMatchProvider,
} from "@accesskit-js/core";
import { createCaslProvider } from "@accesskit-js/provider-casl";
import type { AuthzAction, AuthzResourceType } from "@prood/application";

export const PROOD_ACCESSKIT_ROLES = [
  "ws_admin",
  "ws_member",
  "ws_viewer",
  "prj_admin",
  "prj_member",
  "prj_viewer",
] as const;

export const PROOD_ACCESSKIT_RESOURCE_TYPES: readonly AuthzResourceType[] = [
  "project",
  "task",
  "section",
  "view_tab",
  "note",
  "template",
  "recurrence",
  "audit_log",
] as const;

export const PROOD_ACCESSKIT_READ_ACTIONS: readonly AuthzAction[] = [
  "read",
  "list",
  "search",
  "aggregate",
  "export",
] as const;

export const PROOD_ACCESSKIT_WRITE_ACTIONS: readonly AuthzAction[] = [
  "write",
  "bulk_write",
  "delete",
] as const;

export const PROOD_ACCESSKIT_ALL_ACTIONS: readonly AuthzAction[] = [
  ...PROOD_ACCESSKIT_READ_ACTIONS,
  ...PROOD_ACCESSKIT_WRITE_ACTIONS,
  "admin",
] as const;

const RESOURCE_FIELDS_BY_TYPE: Record<
  AuthzResourceType,
  readonly { name: string; type: "string" | "boolean" | "integer" }[]
> = {
  project: [
    { name: "id", type: "string" },
    { name: "name", type: "string" },
    { name: "visibility", type: "string" },
    { name: "archived", type: "boolean" },
    { name: "deleted", type: "boolean" },
  ],
  task: [
    { name: "id", type: "string" },
    { name: "title", type: "string" },
    { name: "progress", type: "integer" },
    { name: "deleted", type: "boolean" },
  ],
  section: [
    { name: "id", type: "string" },
    { name: "name", type: "string" },
  ],
  view_tab: [
    { name: "id", type: "string" },
    { name: "name", type: "string" },
  ],
  note: [
    { name: "id", type: "string" },
    { name: "title", type: "string" },
  ],
  template: [
    { name: "id", type: "string" },
    { name: "name", type: "string" },
  ],
  recurrence: [
    { name: "id", type: "string" },
    { name: "enabled", type: "boolean" },
  ],
  audit_log: [
    { name: "id", type: "string" },
    { name: "action", type: "string" },
  ],
};

const HARD_PROHIBITED_FIELDS = [
  "passwordHash",
  "apiKeyCiphertext",
  "tokenHash",
  "secret",
] as const;

/**
 * Fixed catalog definition matching Prood's ADR-012 authorization attributes and allowlisted DTO fields.
 */
export const PROOD_ACCESSKIT_CATALOG: CatalogDefinition = {
  catalogVersion: 1,
  id: "prood_work_catalog",
  revision: 1,
  roles: PROOD_ACCESSKIT_ROLES.map((id) => ({ id })),
  resourceTypes: PROOD_ACCESSKIT_RESOURCE_TYPES.map((type) => {
    const fields = RESOURCE_FIELDS_BY_TYPE[type];
    const fieldNames = fields.map((f) => f.name);
    return {
      type,
      attributes: [
        { name: "visibility", type: "string" },
        { name: "archived", type: "boolean" },
        { name: "deleted", type: "boolean" },
        { name: "hasProjectMembership", type: "boolean" },
      ],
      fields: [
        ...fields,
        ...HARD_PROHIBITED_FIELDS.map((name) => ({
          name,
          type: "string" as const,
        })),
      ],
      hardProhibitedFields: [...HARD_PROHIBITED_FIELDS],
      actions: PROOD_ACCESSKIT_ALL_ACTIONS.map((action) => ({
        id: action,
        direction: PROOD_ACCESSKIT_READ_ACTIONS.includes(action)
          ? ("read" as const)
          : ("write" as const),
        fields: [...fieldNames],
      })),
    };
  }),
};

export interface BuildProodPolicyOptions {
  revision?: number;
  extraDenies?: readonly Rule[];
}

/**
 * Builds a bounded strict/1 PolicyDefinition for one resourceType mirroring Prood's
 * project-visibility and role rules (`resolveEffectiveProjectRole`, `canReadProject`,
 * `canWriteProjectTasks`, `canManageProject`).
 */
export function buildProodResourcePolicy(
  workspaceId: string,
  subjectType: AuthzResourceType = "task",
  options: BuildProodPolicyOptions = {},
): PolicyDefinition {
  const revision = options.revision ?? 1;
  const mandatoryDenies: Rule[] = [
    ...(options.extraDenies ?? []).filter((r) => r.subjectType === subjectType),
  ];
  const grants: Grant[] = [];
  const disclosed = RESOURCE_FIELDS_BY_TYPE[subjectType].map((f) => f.name);

  for (const action of PROOD_ACCESSKIT_ALL_ACTIONS) {
    // Soft-deleted projects cannot be accessed or mutated.
    mandatoryDenies.push({
      id: `deny_deleted_${subjectType}_${action}`,
      principalKinds: ["human", "service"],
      roles: [],
      action,
      subjectType,
      conditions: [{ field: "deleted", op: "eq", value: true }],
    });

    // Workspace admin always resolves to project admin (unless project is deleted).
    grants.push({
      id: `grant_ws_admin_${subjectType}_${action}`,
      principalKinds: ["human", "service"],
      roles: ["ws_admin"],
      action,
      subjectType,
      conditions: [{ field: "deleted", op: "eq", value: false }],
      fields: disclosed,
    });

    // Workspace viewer is capped at read-only even if project_membership grants member/admin.
    if (!PROOD_ACCESSKIT_READ_ACTIONS.includes(action)) {
      mandatoryDenies.push({
        id: `deny_ws_viewer_write_${subjectType}_${action}`,
        principalKinds: ["human", "service"],
        roles: ["ws_viewer"],
        action,
        subjectType,
        conditions: [],
      });
    }
  }

  const isAuditLogSubject = subjectType === "audit_log";

  for (const action of PROOD_ACCESSKIT_READ_ACTIONS) {
    if (!isAuditLogSubject) {
      grants.push({
        id: `grant_ws_read_workspace_${subjectType}_${action}`,
        principalKinds: ["human", "service"],
        roles: ["ws_member", "ws_viewer"],
        action,
        subjectType,
        conditions: [
          { field: "deleted", op: "eq", value: false },
          { field: "visibility", op: "eq", value: "workspace" },
        ],
        fields: disclosed,
      });
    }

    grants.push({
      id: `grant_prj_read_${subjectType}_${action}`,
      principalKinds: ["human", "service"],
      roles: isAuditLogSubject ? ["prj_admin"] : ["prj_admin", "prj_member", "prj_viewer"],
      action,
      subjectType,
      conditions: [
        { field: "deleted", op: "eq", value: false },
        { field: "hasProjectMembership", op: "eq", value: true },
      ],
      fields: disclosed,
    });
  }

  for (const action of PROOD_ACCESSKIT_WRITE_ACTIONS) {
    if (isAuditLogSubject) {
      continue;
    }
    const adminOnlyAction = subjectType === "project" && action === "delete";
    if (!adminOnlyAction) {
      grants.push({
        id: `grant_ws_member_write_${subjectType}_${action}`,
        principalKinds: ["human", "service"],
        roles: ["ws_member"],
        action,
        subjectType,
        conditions: [
          { field: "deleted", op: "eq", value: false },
          { field: "visibility", op: "eq", value: "workspace" },
          { field: "hasProjectMembership", op: "eq", value: false },
        ],
        fields: disclosed,
      });

      grants.push({
        id: `grant_prj_write_${subjectType}_${action}`,
        principalKinds: ["human", "service"],
        roles: ["prj_admin", "prj_member"],
        action,
        subjectType,
        conditions: [
          { field: "deleted", op: "eq", value: false },
          { field: "hasProjectMembership", op: "eq", value: true },
        ],
        fields: disclosed,
      });
    } else {
      grants.push({
        id: `grant_prj_admin_${subjectType}_delete`,
        principalKinds: ["human", "service"],
        roles: ["prj_admin"],
        action: "delete",
        subjectType,
        conditions: [
          { field: "deleted", op: "eq", value: false },
          { field: "hasProjectMembership", op: "eq", value: true },
        ],
        fields: disclosed,
      });
    }
  }

  grants.push({
    id: `grant_prj_admin_${subjectType}_admin`,
    principalKinds: ["human", "service"],
    roles: ["prj_admin"],
    action: "admin",
    subjectType,
    conditions: [
      { field: "deleted", op: "eq", value: false },
      { field: "hasProjectMembership", op: "eq", value: true },
    ],
    fields: disclosed,
  });

  return {
    schemaVersion: 1,
    semanticsVersion: "strict/1",
    id: `prood_policy_${subjectType}_${workspaceId}`,
    tenantId: workspaceId,
    revision,
    mandatoryDenies,
    grants,
  };
}

export function computeCanonicalDigest(value: unknown): string {
  const json = JSON.stringify(value);
  return `sha256_${createHash("sha256").update(json).digest("hex").slice(0, 32)}`;
}

export function compileProodResourcePolicy(
  workspaceId: string,
  subjectType: AuthzResourceType = "task",
  options: BuildProodPolicyOptions & { provider?: RuleMatchProvider } = {},
): {
  compiled: CompiledPolicy;
  policy: PolicyDefinition;
  provider: RuleMatchProvider;
} {
  const provider = options.provider ?? createCaslProvider();
  const policy = buildProodResourcePolicy(workspaceId, subjectType, options);
  const catalogDigest = computeCanonicalDigest(PROOD_ACCESSKIT_CATALOG);
  const policyDigest = computeCanonicalDigest(policy);
  const result = compilePolicy(
    policy,
    {
      id: policy.id,
      revision: policy.revision,
      digest: policyDigest,
      semanticsVersion: policy.semanticsVersion,
    },
    PROOD_ACCESSKIT_CATALOG,
    {
      id: PROOD_ACCESSKIT_CATALOG.id,
      revision: PROOD_ACCESSKIT_CATALOG.revision,
      digest: catalogDigest,
    },
    provider,
  );
  if (result.status !== "ok") {
    throw new Error(
      `Failed to compile Prood AccessKit policy (${subjectType}): ${result.reasonCode} (${result.stage})`,
    );
  }
  return { compiled: result.compiled, policy, provider };
}
