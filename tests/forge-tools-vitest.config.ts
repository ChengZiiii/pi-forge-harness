import { defineConfig } from "vitest/config"
export default defineConfig({ test: { include: ["tests/forge-tools*.test.ts"] } })
