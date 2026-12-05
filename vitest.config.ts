import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["tests/unit/**/*.test.ts"],
          environment: "node",
        },
      },
      {
        test: {
          name: "db-contracts",
          include: ["tests/contracts/**/*.test.ts"],
          exclude: ["tests/contracts/**/*.sla.test.ts"],
          environment: "node",
          testTimeout: 15000,
        },
      },
      {
        test: {
          name: "db-sla",
          include: ["tests/contracts/**/*.sla.test.ts"],
          environment: "node",
          fileParallelism: false,
          testTimeout: 120000,
        },
      },
      {
        test: {
          name: "retraced-integration",
          include: ["tests/integration/retraced/**/*.test.ts"],
          environment: "node",
          fileParallelism: false,
          testTimeout: 60000,
        },
      },
      {
        test: {
          name: "mailpit-integration",
          include: ["tests/integration/email/**/*.test.ts"],
          environment: "node",
          fileParallelism: false,
          testTimeout: 60000,
        },
      },
      {
        test: {
          name: "stage4-exit-integration",
          include: ["tests/integration/stage4-exit/**/*.test.ts"],
          environment: "node",
          fileParallelism: false,
          testTimeout: 90000,
        },
      },
    ],
  },
});
