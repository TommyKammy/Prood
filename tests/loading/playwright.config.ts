import { defineConfig } from "@playwright/test";

// Separate from the sharded functional suite and the local timing benchmark.
export default defineConfig({
  testDir: ".",
  workers: 1,
  reporter: "list",
  timeout: 60_000,
  use: { viewport: { width: 1440, height: 900 } },
});
