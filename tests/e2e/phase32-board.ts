import { expect, type Page } from "@playwright/test";
import type { CustomFieldDefinitionResponse, MeResponse, ProjectViewTabResponse } from "@prood/contracts";
import {
  ADMIN_EMAIL, ADMIN_PASSWORD, USER_PASSWORD, VIEWER_EMAIL, api, bootstrapAdmin,
  createProject, createTask, createWorkspace, patchTask,
  type E2EServer,
} from "./helpers.js";

export async function login(server: E2EServer, page: Page, viewer = false) {
  expect((await page.request.post(server.baseURL + "/api/auth/sign-in/email", {
    headers: { origin: server.baseURL },
    data: viewer ? { email: VIEWER_EMAIL, password: USER_PASSWORD } : { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  })).ok()).toBe(true);
}

export async function setupBoard(server: E2EServer, page: Page) {
  const jar = await bootstrapAdmin(server);
  const ws = await createWorkspace(server, jar, "Studio", "board-axes");
  const project = await createProject(server, jar, ws.id, "Release");
  const root = "/api/v1/projects/" + project.id;
  const field = (await api<CustomFieldDefinitionResponse>(server.baseURL, root + "/custom-fields", {
    jar, method: "POST", json: { name: "Status", fieldType: "single_select",
      options: [{ label: "Review" }, { label: "Ready" }] },
  })).data.field;
  const me = (await api<MeResponse>(server.baseURL, "/api/v1/me", { jar })).data.user.id;
  const done = project.statuses.find(s => s.category === "done")!;
  const a = await createTask(server, jar, project.id, { title: "Prepare", statusId: done.id,
    dueOn: "2000-01-01", assigneeId: me, customFields: { [field.id]: field.options[0]!.id } });
  const b = await createTask(server, jar, project.id, { title: "Publish", statusId: null });
  expect((await patchTask(server, jar, b.id, { completedAt: new Date().toISOString(), expectedVersion: b.version })).status).toBe(200);
  const url = server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=board&completion=all";
  const group = page.locator("[data-board-group-by]");
  const column = (key: string) => page.locator('[data-board-column="' + key + '"]');
  const views = () => server.db.uow.run(repos => repos.projectViewTabs.listByProject(project.id));
  const createView = async (layout: object) => {
    const result = await api<ProjectViewTabResponse>(server.baseURL, root + "/views", {
      jar, method: "POST", json: { name: "Workflow", viewKind: "board", layout },
    });
    expect(result.status).toBe(201);
    return result.data.tab;
  };
  await login(server, page);
  return { jar, ws, root, project, me, a, b, done, field, url, group, column, views, createView };
}
