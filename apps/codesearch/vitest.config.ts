import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    setupFiles: [
      "../../shared/test-fetch-new-connections.ts",
      "src/test/setup-evlog.ts",
    ],
    server: { deps: { inline: ["zod"] } },
  },
})
