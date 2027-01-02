import { readPermissions } from "./control-read-permissions.mjs";
import { permissionChecks } from "./control-permission-checks.mjs";
import { defineConfig } from "vitest/config";
import { contracts } from "./control-contracts.mjs";

import { checks, file } from "./internal-audits.mjs";

const db = process.env.PROOD_TEST_DB;
export default defineConfig({
  test: {
    include: [...new Set([...contracts.flatMap(([, file, , , opts]) => [file, opts?.alsoFile].filter(Boolean).map(f => "tests/" + f + ".test.ts")),
      ...[...permissionChecks, ...readPermissions].map(c => "tests/" + c.file + ".test.ts"),
      ...checks.map(([name]) => file(name)), "tests/unit/control-boundaries.test.ts"])],
    testTimeout: 45000,
    maxWorkers: 3,
    coverage: {
      provider: "v8",
      enabled: true,
      // Vitest 4 expands explicit includes to unloaded files, including duplicate build output.
      exclude: ["**/node_modules/**", "**/*.d.ts", "tests/**", "scripts/**", "apps/web/**", "*.config.*"],
      reporter: ["json-summary", "json"],
      reportsDirectory: "coverage/controls-" + db,
    },
  },
});
