import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  workers: 1,
  timeout: 900_000,
  reporter: "list",
  use: { channel: "chrome", viewport: { width: 1440, height: 900 } },
});
