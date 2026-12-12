import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    environment: "node",
    testTimeout: 120_000,
    hookTimeout: 120_000,
    globalSetup: ["vitest.setup.ts"],
    include: ["src/**/*.test.ts"],
  },
})
