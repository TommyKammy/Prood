import { expect, test } from "@playwright/test";
import type { ProjectViewTabResponse, CustomFieldDefinitionListResponse, TaskResponse, TaskListResponse } from "@prood/contracts";
import { ADMIN_EMAIL, ADMIN_PASSWORD, api, bootstrapAdmin, createWorkspace, createProject, createTask,
  getTask, startE2EServer } from "./helpers.js";

test("status field writes and legacy controls round-trip without changing completion or duplicating the field", async ({ page }) => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Status", "status-bridge");
    const project = await createProject(server, jar, ws.id, "Review");
    const other = await createProject(server, jar, ws.id, "Private", "private");
    const field = project.statusFieldId!;
    const [todo, progress, done] = project.statuses;
    expect(field).toMatch(/^cfd_/);
    expect(project.statuses.every(s => s.fieldId === field && s.optionId?.startsWith("cfo_"))).toBe(true);
    const root = "/api/v1/projects/" + project.id;
    const fields = await api<CustomFieldDefinitionListResponse>(server.baseURL, root + "/custom-fields?includeStatus=1", { jar });
    expect(fields.data.fields).toMatchObject([{ id: field, fieldType: "single_select",
      options: project.statuses.map(s => ({ id: s.optionId, label: s.name })) }]);
    const old = await api<CustomFieldDefinitionListResponse>(server.baseURL, root + "/custom-fields", { jar });
    expect(old.data.fields).toEqual([]);
    const task = await createTask(server, jar, project.id, { title: "Bridge", customFields: { [field]: done!.optionId } });
    expect(task).toMatchObject({ statusId: done!.id, completedAt: null });
    const path = "/api/v1/tasks/" + task.id;
    const read = async () => (await api<TaskResponse>(server.baseURL, path + "?includeStatus=1", { jar })).data.task;
    const patch = (json: Record<string, unknown>) => api<TaskResponse>(server.baseURL, path, { jar, method: "PATCH", json });
    for (const bad of [
      { statusId: null, customFields: { [field]: progress!.optionId } },
      { statusId: done!.id, customFields: { [field]: null } },
      { customFields: { [field]: other.statuses[0]!.optionId } },
      { customFields: { [field]: todo!.id } },
      { customFields: { [other.statusFieldId!]: other.statuses[0]!.optionId } },
    ]) expect((await patch({ ...bad, title: "must roll back", expectedVersion: task.version })).status).toBe(400);
    expect(await read()).toMatchObject({ title: "Bridge", version: task.version, statusId: done!.id,
      customFields: { [field]: done!.optionId } });
    expect((await patch({ statusId: todo!.id, customFields: { [field]: todo!.optionId }, expectedVersion: task.version })).status).toBe(200);
    expect((await patch({ customFields: { [field]: null }, expectedVersion: task.version })).status).toBe(409);
    const written = await api(server.baseURL, path + "/custom-fields", {
      method: "PUT", jar, json: { values: { [field]: progress!.optionId }, expectedTaskVersion: task.version + 1 },
    });
    expect(written.status).toBe(200);
    expect((await getTask(server, jar, task.id)).task?.statusId).toBe(progress!.id);
    const list = await api<TaskListResponse>(server.baseURL, root + "/tasks?status=" + progress!.id + "&includeStatus=1", { jar });
    expect(list.data.tasks).toMatchObject([{ id: task.id, customFields: { [field]: progress!.optionId } }]);
    const all = await api<TaskListResponse>(server.baseURL, root + "/tasks?includeStatus=1", { jar });
    expect(all.data.tasks).toMatchObject([{ id: task.id, customFields: { [field]: progress!.optionId } }]);
    const login = await page.request.post(server.baseURL + "/api/auth/sign-in/email", {
      headers: { origin: server.baseURL }, data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(login.ok()).toBe(true);
    await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=list&task=" + task.id);
    const pane = page.locator("[data-task-pane]");
    await expect(pane.locator("[data-task-pane-status]")).toHaveValue(progress!.id);
    await pane.locator("[data-pane-group=fields] > summary").click();
    await expect(pane.locator("[data-task-cf-input]")).toHaveCount(0);
    await pane.locator("[data-task-pane-status]").click();
    await pane.locator(`[data-quick-choice="${done!.id}"]`).click();
    await expect.poll(read).toMatchObject({ statusId: done!.id, completedAt: null, customFields: { [field]: done!.optionId } });
    await page.reload();
    await expect(pane.locator("[data-task-pane-status]")).toHaveValue(done!.id);
    const latest = await read();
    expect((await patch({ expectedVersion: latest.version, customFields: { [field]: null } })).status).toBe(200);
    const cleared = await read();
    expect(cleared.statusId).toBeNull();
    expect(cleared.customFields?.[field]).toBeUndefined();
  } finally { await server.close(); }
});

test("concurrent status additions keep every mapped choice in project order", async () => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Workflow", "workflow-writes");
    const project = await createProject(server, jar, ws.id, "Concurrent choices");
    const root = "/api/v1/projects/" + project.id;
    const writes = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      api(server.baseURL, root + "/statuses", {
        jar, method: "POST", json: { name: "Stage " + i, category: "in_progress" },
      })));
    expect(writes.map(result => result.status)).toEqual(Array(6).fill(201));
    const statuses = await server.db.uow.run(repos => repos.statuses.listByProject(project.id));
    expect(statuses).toHaveLength(project.statuses.length + writes.length);
    const fields = await api<CustomFieldDefinitionListResponse>(server.baseURL, root + "/custom-fields?includeStatus=1", { jar });
    const options = fields.data.fields.find(f => f.id === project.statusFieldId)!.options;
    expect(options.map(o => [o.id, o.label])).toEqual(statuses.map(s => [s.optionId, s.name]));
    expect(new Set(statuses.map(s => s.position)).size).toBe(statuses.length);
  } finally { await server.close(); }
});

test("restoring a trashed subtask after its parent moves cannot expose a source status", async () => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Trash", "trash-status");
    const source = await createProject(server, jar, ws.id, "Original");
    const target = await createProject(server, jar, ws.id, "Destination");
    const parent = await createTask(server, jar, source.id, { title: "Parent" });
    const child = await createTask(server, jar, source.id, {
      title: "Child", parentTaskId: parent.id, statusId: source.statuses[1]!.id,
    });
    expect(child.projectId).toBeNull();
    const path = "/api/v1/tasks/" + child.id;
    expect((await api(server.baseURL, path + "?expectedVersion=" + child.version, { method: "DELETE", jar })).status).toBe(200);
    const moved = await api(server.baseURL, "/api/v1/tasks/" + parent.id + "/move", {
      method: "POST", jar, json: { projectId: target.id, expectedVersion: parent.version },
    });
    expect(moved.status).toBe(200);
    const restore = await api(server.baseURL, "/api/v1/workspaces/" + ws.id + "/trash/task/" + child.id + "/restore",
      { method: "POST", jar });
    expect(restore.status).toBe(200);
    const read = await api<TaskResponse>(server.baseURL, path + "?includeStatus=1", { jar });
    expect(read.data.task).toMatchObject({ effectiveProjectId: target.id, statusId: target.statuses[1]!.id,
      customFields: { [target.statusFieldId!]: target.statuses[1]!.optionId }, completedAt: null });
    expect(await server.db.kysely.selectFrom("task_custom_field_values").select("project_id")
      .where("task_id", "=", child.id).execute()).toEqual([{ project_id: target.id }]);
  } finally { await server.close(); }
});

test("deleting a status updates saved filters exactly once and rejects stale view writes", async () => {
  const server = await startE2EServer();
  try {
    const jar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, jar, "Views", "status-views");
    const project = await createProject(server, jar, ws.id, "Workflow views");
    const [from, to] = project.statuses;
    const root = "/api/v1/projects/" + project.id;
    const prefix = project.statusFieldId + ":";
    const filters = { status: [from!.id, to!.id, "none"], cf: [prefix + from!.optionId] };
    const save = () => api<ProjectViewTabResponse>(server.baseURL, root + "/views", {
      method: "POST", jar, json: { name: "Stages", viewKind: "list", filters },
    });
    const created = await save();
    expect(created.status).toBe(201);
    const { tab } = created.data;
    const removed = await api(server.baseURL, root + "/statuses/" + from!.id, {
      method: "DELETE", jar, json: { expectedFieldId: from!.fieldId, expectedFieldVersion: from!.fieldVersion, replacementStatusId: to!.id },
    });
    expect(removed.status).toBe(200);
    const stored = await server.db.uow.run(repos => repos.projectViewTabs.findById(tab.id));
    expect(stored?.filters.status).toEqual([to!.id, "none"]);
    expect(stored?.filters.cf).toEqual([prefix + to!.optionId]);
    expect(stored?.version).toBe(tab.version + 1);
    const stale = await api(server.baseURL, root + "/views/" + tab.id, {
      method: "PATCH", jar, json: { name: "Stale", expectedVersion: tab.version },
    });
    expect(stale.status).toBe(409);
    expect((await save()).status).toBe(400);
  } finally { await server.close(); }
});
