import { expect, test } from "@playwright/test";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  api,
  bootstrapAdmin,
  inviteUser,
  MEMBER_EMAIL,
  startE2EServer,
  type E2EServer,
} from "./helpers.js";
import type {
  CreateWorkspaceResponse,
  ProjectResponse,
  TaskResponse,
} from "@prood/contracts";

// Valid 1x1 red PNG
const VALID_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082",
  "hex",
);
const FAKE_SVG_PNG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
  "utf8",
);

let server: E2EServer | null = null;

test.afterEach(async () => {
  if (server) {
    await server.close();
    server = null;
  }
});

test("TaskPane attachment upload renders inline image under strict CSP with Content-Disposition: attachment, rejects SVG/HTML masquerade, enforces 404 isolation, and records Retraced audit", async ({
  page,
}) => {
  server = await startE2EServer({ withAuditWorker: true });
  const adminJar = await bootstrapAdmin(server);

  const wsRes = await api<CreateWorkspaceResponse>(
    server.baseURL,
    "/api/v1/workspaces",
    { method: "POST", jar: adminJar, json: { name: "Stage3 Attachments WS" } },
  );
  expect(wsRes.status).toBe(201);
  const workspaceId = wsRes.data.workspace.id;

  // Invite a second member who is NOT added to the private project.
  const outsiderJar = await inviteUser(
    server,
    adminJar,
    workspaceId,
    MEMBER_EMAIL,
    "member",
  );

  const prjRes = await api<ProjectResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/projects`,
    {
      method: "POST",
      jar: adminJar,
      json: { name: "Secret Attachments", visibility: "private", kind: "general" },
    },
  );
  expect(prjRes.status).toBe(201);
  const projectId = prjRes.data.project.id;

  const taskRes = await api<TaskResponse>(
    server.baseURL,
    `/api/v1/projects/${projectId}/tasks`,
    { method: "POST", jar: adminJar, json: { title: "Verify attachments E2E" } },
  );
  expect(taskRes.status).toBe(201);
  const taskId = taskRes.data.task.id;

  const cspViolations: string[] = [];
  const consoleErrors: string[] = [];
  await page.addInitScript(() => {
    (window as unknown as { __proodCspViolations?: string[] }).__proodCspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      (window as unknown as { __proodCspViolations: string[] }).__proodCspViolations.push(
        `${event.violatedDirective}:${event.blockedURI}`,
      );
    });
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await page.goto(`${server.baseURL}/`);
  await page.locator("[data-login-form]").waitFor();
  await page.fill('input[name="email"]', ADMIN_EMAIL);
  await page.fill('input[name="password"]', ADMIN_PASSWORD);
  await page.click('[data-login-form] button[type="submit"]');
  await page.locator('[data-nav-view="list"]').waitFor();
  const consoleBaseline = consoleErrors.length;

  await page.locator(`[data-project-id="${projectId}"]`).click();
  await page.locator(`[data-task-row="${taskId}"] [data-list-open-task]`).click();
  await expect(page.locator("[data-task-pane]")).toBeVisible();
  await page.locator("[data-pane-group=related] > summary").click();
  const fileInput = page.locator("[data-task-pane-attachment-input]");
  await expect(fileInput).toBeVisible();

  // 1. Masqueraded SVG-as-PNG upload is rejected with clear UI error.
  await fileInput.setInputFiles({
    name: "evil.png",
    mimeType: "image/png",
    buffer: FAKE_SVG_PNG,
  });
  await expect(page.locator("[data-task-pane-attachment-error]")).toBeVisible();
  await expect(page.locator("[data-attachment-id]")).toHaveCount(0);

  // 2. Valid PNG upload succeeds and renders <img> inside TaskPane even with Content-Disposition: attachment.
  await fileInput.setInputFiles({
    name: "screenshot.png",
    mimeType: "image/png",
    buffer: VALID_PNG,
  });
  const item = page.locator("[data-attachment-id]").first();
  await expect(item).toBeVisible();
  const attachmentId = await item.getAttribute("data-attachment-id");
  expect(attachmentId).toMatch(/^att_/);

  const img = page.locator(`[data-attachment-image="${attachmentId}"]`);
  await expect(img).toBeVisible();
  await expect
    .poll(async () =>
      img.evaluate((node) => {
        const el = node as HTMLImageElement;
        return el.complete && el.naturalWidth > 0;
      }),
    )
    .toBe(true);

  // 3. Direct non-member fetch to the same-origin proxy URL returns 404.
  const outsiderFetch = await fetch(
    `${server.baseURL}/api/v1/attachments/${attachmentId}`,
    { headers: { cookie: outsiderJar.toHeader() } },
  );
  expect(outsiderFetch.status).toBe(404);

  // 4. Delete attachment from UI and confirm subsequent fetch returns 404.
  await page.locator(`[data-attachment-delete="${attachmentId}"]`).click();
  await expect(page.locator(`[data-attachment-id="${attachmentId}"]`)).toHaveCount(0);

  const afterDeleteFetch = await fetch(
    `${server.baseURL}/api/v1/attachments/${attachmentId}`,
    { headers: { cookie: adminJar.toHeader() } },
  );
  expect(afterDeleteFetch.status).toBe(404);

  // 5. Flush worker and confirm Retraced audit contains upload, download, and delete events.
  await server.flushWorker();
  const auditRes = await api<{ events: Array<{ action: string; outcome: string }> }>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/audit/events?projectId=${projectId}&limit=50`,
    { jar: adminJar },
  );
  expect(auditRes.status).toBe(200);
  const actions = auditRes.data.events.map((e) => `${e.action}:${e.outcome}`);
  expect(actions).toContain("attachment.uploaded:succeeded");
  expect(actions).toContain("attachment.downloaded:succeeded");
  expect(actions).toContain("attachment.deleted:succeeded");
  expect(actions).toContain("attachment.upload.denied:denied");
  expect(actions).toContain("attachment.download.denied:denied");

  // 6. Zero CSP violations and zero unexpected browser console errors (excluding the expected 415 rejection).
  const pageViolations = await page.evaluate(
    () => (window as unknown as { __proodCspViolations?: string[] }).__proodCspViolations ?? [],
  );
  expect([...cspViolations, ...pageViolations]).toEqual([]);
  const unexpectedConsoleErrors = consoleErrors
    .slice(consoleBaseline)
    .filter((msg) => !msg.includes("status of 415"));
  expect(unexpectedConsoleErrors).toEqual([]);
});
