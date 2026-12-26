import { expect, type Locator, type Page } from "@playwright/test";

export interface PageHealth {
  cspViolations: string[];
  consoleErrors: string[];
  pageErrors: string[];
}

export async function attachHealthListeners(page: Page): Promise<PageHealth> {
  const health: PageHealth = {
    cspViolations: [],
    consoleErrors: [],
    pageErrors: [],
  };
  await page.addInitScript(() => {
    const violations: string[] = [];
    (window as unknown as Record<string, unknown>).__proodCspViolations = violations;
    document.addEventListener("securitypolicyviolation", (event) => {
      violations.push(
        `${event.violatedDirective} :: ${event.blockedURI || event.sourceFile || "inline"}`,
      );
    });
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      health.consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    health.pageErrors.push(String(err));
  });
  return health;
}

export async function assertCleanHealth(page: Page, health: PageHealth): Promise<void> {
  const csp = await page.evaluate(() => {
    return (
      ((window as unknown as Record<string, unknown>).__proodCspViolations as
        | string[]
        | undefined) ?? []
    );
  });
  expect(csp, "Expected zero CSP violations").toEqual([]);
  expect(health.consoleErrors, "Expected zero console errors").toEqual([]);
  expect(health.pageErrors, "Expected zero page errors").toEqual([]);
}

export async function signIn(
  page: Page,
  baseURL: string,
  email: string,
  password: string,
  health?: PageHealth,
): Promise<void> {
  await page.goto(baseURL);
  await page.fill('input[type="email"]', email);
  await page.fill('input[type="password"]', password);
  await page.click('button[type="submit"]');
  await expect(page.locator("[data-nav-view='timeline']")).toBeVisible();
  // Clear expected unauthenticated GET /api/v1/me 401 logged before sign-in
  if (health) {
    health.consoleErrors.length = 0;
  }
}

export async function visibleBox(locator: Locator) {
  let box: Awaited<ReturnType<Locator["boundingBox"]>>;
  await expect.poll(async () => {
    box = await locator.boundingBox();
    return box;
  }, { message: `Waiting for bounds of ${locator}` }).not.toBeNull();
  return box!;
}
