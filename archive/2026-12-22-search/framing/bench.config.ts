import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    root: process.cwd(),
    include: ["archive/2026-12-22-search/framing/bench-session.test.ts"],
    testTimeout: 120000,
  },
})
