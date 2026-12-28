import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    retry: 2,
    // On Windows, concurrent Git, npm and SQLite suites compete with timed disk
    // benchmarks. Limit file workers, not concurrency exercised inside each test.
    ...(process.platform === "win32" ? { maxWorkers: 2 } : {}),
    globals: true,
    // site/ is a standalone sub-project (see site/web/vitest.config.ts) with its
    // own `@/` alias and test script — keep it out of the root suite.
    include: ["test/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", "site/**"],
    coverage: {
      enabled: false, // opt-in via --coverage flag
      provider: "v8",
      reporter: ["text", "json-summary", "lcov"],
      include: ["src/**/*.ts"],
      exclude: [
        "src/**/*.test.ts",
        "src/**/__tests__/**",
      ],
      thresholds: {
        statements: 95,
        branches: 95,
        functions: 95,
        lines: 95,
      },
    },
  },
});
