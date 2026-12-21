import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["archive/2026-12-22-search/walk/probe.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    retry: 0,
    testTimeout: 120000,
  },
})
