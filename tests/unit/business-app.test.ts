import { describe, expect, it } from "vitest";
import { generateEntityId, permitsBusinessApp, registerBusinessApp, type ProjectId } from "@prood/domain";

const bytes = new Uint8Array(10);
const projectId = generateEntityId("prj", 1, bytes);
const other = generateEntityId("prj", 2, bytes);
const ownerId = generateEntityId("usr", 1, bytes);
const context = {
  id: generateEntityId("app", 1, bytes), workspaceId: generateEntityId("wks", 1, bytes),
  isAdmin: true, isMember: (id: string) => id === ownerId,
  canManageProject: (id: ProjectId) => id === projectId,
};
const basic = { displayName: " CRM ", origin: "https://CRM.example:443/", ownerId };
const input = { ...basic, projectIds: [projectId], operations: ["task.create"] };
const request = { appId: context.id, workspaceId: context.workspaceId, projectId, operation: "task.create" } as const;

describe("business app registration", () => {
  it("starts without grants and normalizes the display name and HTTPS origin", () => {
    const app = registerBusinessApp(basic, context);
    expect(app).toMatchObject({ id: context.id, displayName: "CRM", origin: "https://crm.example", projectIds: [], operations: [] });
    expect(permitsBusinessApp(app, request)).toBe(false);
  });

  it("requires administrator, workspace member owner and management of every project", () => {
    expect(registerBusinessApp(input, { ...context, isAdmin: false })).toBeNull();
    expect(registerBusinessApp(input, { ...context, isMember: () => false })).toBeNull();
    expect(registerBusinessApp({ ...input, projectIds: [projectId, other] }, context)).toBeNull();
  });

  it.each([
    { id: context.id }, { status: "active" }, { displayName: " " }, { ownerId: projectId },
    { projectIds: ["*"] }, { projectIds: [projectId, projectId] }, { operations: ["task.delete"] },
    { operations: ["task.read", "task.read"] }, { operations: null },
    ...["http://crm.example", "https://a@crm.example", "https://crm.example/path",
      "https://crm.example?x", "https://crm.example#", "https://:443"].map(origin => ({ origin })),
  ])("rejects invalid fields %j", patch => {
    expect(registerBusinessApp({ ...input, ...patch }, context)).toBeNull();
  });

  it("uses the current app, workspace, project and operation on every call", () => {
    const app = registerBusinessApp(input, context)!;
    expect(permitsBusinessApp(app, request)).toBe(true);
    expect(permitsBusinessApp(null, request)).toBe(false);
    expect(permitsBusinessApp(app, { ...request, projectId: other })).toBe(false);
    expect(permitsBusinessApp(app, { ...request, operation: "task.read" })).toBe(false);
    expect(permitsBusinessApp(app, { ...request, appId: generateEntityId("app", 2, bytes) })).toBe(false);
    expect(permitsBusinessApp(app, { ...request, workspaceId: generateEntityId("wks", 2, bytes) })).toBe(false);
    for (const status of ["suspended", "deleted"] as const) {
      expect(permitsBusinessApp({ ...app, status }, request)).toBe(false);
    }
    expect(permitsBusinessApp({ ...app, projectIds: [] }, request)).toBe(false);
    expect(permitsBusinessApp({ ...app, operations: [] }, request)).toBe(false);
  });
});
