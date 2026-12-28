import { expect, test, type Page } from "@playwright/test";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  startE2EServer,
} from "./helpers.js";

const VALID_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082",
  "hex",
);
const VALID_PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "utf8");

async function loginPage(page: Page, baseURL: string) {
  await page.goto(baseURL);
  await page.fill('input[name="email"]', ADMIN_EMAIL);
  await page.fill('input[name="password"]', ADMIN_PASSWORD);
  await page.click("[data-login-form] button[type=submit]");
  await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();
}

test("Phase 30 PR-A: Project Files tab, Image/PDF preview under strict CSP, Escape keeps TaskPane open, restore, trash linkage, and 390px layout", async ({
  page,
}) => {
  const server = await startE2EServer();
  const cspViolations: string[] = [];
  await page.exposeFunction("__recordProodCsp", (detail: string) => {
    cspViolations.push(detail);
  });
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      const rec = (window as unknown as { __recordProodCsp?: (d: string) => void }).__recordProodCsp;
      rec?.(`${event.violatedDirective}:${event.blockedURI}`);
    });
  });
  page.on("console", (msg) => {
    if (msg.type() === "error" && /content security policy|csp/i.test(msg.text())) {
      cspViolations.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    if (/content security policy|csp/i.test(err.message)) {
      cspViolations.push(err.message);
    }
  });

  try {
    const adminJar = await bootstrapAdmin(server);
    const ws = await createWorkspace(server, adminJar, "Files Studio", "files-studio");
    const prj = await createProject(server, adminJar, ws.id, "Assets");
    const task = await createTask(server, adminJar, prj.id, { title: "Upload Assets" });

    await loginPage(page, server.baseURL);
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${prj.id}&view=list&task=${task.id}`);
    await page.locator("[data-pane-group=related] > summary").click();
    await expect(page.locator("[data-task-pane-attachment-input]")).toBeVisible();

    // Upload PNG and PDF via TaskPane
    const fileInput = page.locator("[data-task-pane-attachment-input]");
    await fileInput.setInputFiles({ name: "banner.png", mimeType: "image/png", buffer: VALID_PNG });
    await expect(page.locator("[data-task-pane-attachments] [data-attachment-id]")).toHaveCount(1);

    await fileInput.setInputFiles({ name: "brief.pdf", mimeType: "application/pdf", buffer: VALID_PDF });
    await expect(page.locator("[data-task-pane-attachments] [data-attachment-id]")).toHaveCount(2);

    // H3 + T3: Open image preview from TaskPane, click Next -> PDF, then Escape closes ONLY preview (TaskPane stays open!)
    await page.locator("[data-task-pane-attachments] [data-attachment-preview-thumb]").first().click();
    const paneDialog = page.locator("[data-attachment-preview-dialog]");
    await expect(paneDialog).toBeVisible();
    await expect(paneDialog.locator(".prood-preview-image")).toBeVisible();
    expect(await paneDialog.locator("[style]").count()).toBe(0);

    await paneDialog.locator("[data-preview-next]").click();
    await expect(paneDialog.locator("[data-preview-pdf]")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(paneDialog).toBeHidden();
    await expect(page.locator("[data-task-pane]")).toBeVisible();

    // Open Project Files tab
    await page.goto(`${server.baseURL}/?workspace=${ws.id}&project=${prj.id}&view=files`);
    const filesView = page.locator('[data-testid="project-files-view"]');
    await expect(filesView).toBeVisible();
    await expect(filesView.locator("[data-file-id]")).toHaveCount(2);
    expect(await filesView.locator("[style]").count()).toBe(0);

    // Filter by Image / PDF
    await filesView.locator('[data-files-type="image"]').click();
    await expect(filesView.locator("[data-file-id]")).toHaveCount(1);
    await expect(filesView.locator(".prood-file-name")).toHaveText("banner.png");

    await filesView.locator('[data-files-type="pdf"]').click();
    await expect(filesView.locator("[data-file-id]")).toHaveCount(1);
    await expect(filesView.locator(".prood-file-name")).toHaveText("brief.pdf");

    // T2: Open PDF preview modal -> verify inline response headers & iframe src & zero [style]
    const pdfRespPromise = page.waitForResponse(
      (res) => res.url().includes("preview=inline") && res.status() === 200,
    );
    await filesView.locator("[data-file-preview]").first().click();
    // Chrome's PDF viewer can expose a reduced CSP through response.headers().
    const pdfHeaders = await (await pdfRespPromise).allHeaders();
    expect(pdfHeaders["content-disposition"]).toMatch(/^inline;/);
    expect(pdfHeaders["content-security-policy"]).toBe("default-src 'none'; frame-ancestors 'self'");
    const pdfDialog = page.locator("[data-attachment-preview-dialog]");
    await expect(pdfDialog).toBeVisible();
    const pdfSrc = await pdfDialog.locator("[data-preview-pdf]").getAttribute("src");
    expect(pdfSrc).toMatch(/^\/api\/v1\/attachments\/att_[0-9a-hjkmnp-tv-z]{26}\?preview=inline$/);
    expect(await pdfDialog.locator("[style]").count()).toBe(0);

    // T5: Mobile 390px viewport with preview modal open & on Files list has no page overflow
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
    await page.keyboard.press("Escape");
    await expect(pdfDialog).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
    await page.setViewportSize({ width: 1280, height: 720 });

    // Delete PDF -> switch to Deleted tab -> Restore -> back in Active tab
    await filesView.locator("[data-file-delete]").first().click();
    await expect(filesView.locator("[data-file-id]")).toHaveCount(0);
    await filesView.locator('[data-files-status="deleted"]').click();
    await expect(filesView.locator("[data-file-id]")).toHaveCount(1);
    await filesView.locator("[data-file-restore]").first().click();
    await expect(filesView.locator("[data-file-id]")).toHaveCount(0);
    await filesView.locator('[data-files-status="active"]').click();
    await expect(filesView.locator("[data-file-id]")).toHaveCount(1);

    // Trash parent task -> files disappear -> restore task -> files reappear
    const delTaskRes = await api(server.baseURL, `/api/v1/tasks/${task.id}?expectedVersion=1`, {
      method: "DELETE",
      jar: adminJar,
    });
    expect(delTaskRes.status).toBe(200);
    await page.reload();
    await expect(filesView.locator("[data-files-empty]")).toBeVisible();

    const restoreTaskRes = await api(server.baseURL, `/api/v1/workspaces/${ws.id}/trash/task/${task.id}/restore`, {
      method: "POST",
      jar: adminJar,
    });
    expect(restoreTaskRes.status).toBe(200);
    await page.reload();
    await expect(filesView.locator("[data-file-id]")).toHaveCount(2);

    // T4: CSP violations accumulated across ALL navigations
    expect(cspViolations).toEqual([]);
  } finally {
    await server.close();
  }
});
