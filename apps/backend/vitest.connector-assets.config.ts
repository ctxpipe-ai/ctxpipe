import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    environment: "node",
    // As in vitest.config.ts: a kept connection has a timer of its own, which
    // a test with fake timers then counts.
    setupFiles: ["../../shared/test-fetch-new-connections.ts"],
    // Native OpenWorkflow/Postgres proof and real-Postgres integration tests
    // need DATABASE_URL. They are not
    // part of the unit-level connector-asset gate.
    exclude: ["**/*.contract.test.ts", "**/*.integration.test.ts"],
    include: [
      "src/services/*/{assets,client,converter,incremental,markdown-images,page-tree,signature,sync}.test.ts",
      "src/config/env-{google-drive,microsoft-entra,pagerduty}.test.ts",
      "src/services/confluence/forge-confluence-webhook.test.ts",
      "src/services/github/installation-write-client.test.ts",
      "src/lib/forge-app-manifest.test.ts",
      "src/models/{notion-connector,pagerduty-connector,repositories}.test.ts",
      "src/routes/v1/connectors-{atlassian,linear,notion,pagerduty,slack}.test.ts",
      "src/routes/webhooks/{atlassian,linear,notion,pagerduty,slack}/*.test.ts",
      "src/routes/webhooks/github/github.test.ts",
      "src/routes/webhooks/github/github-{confluence,linear,notion,pagerduty}-push.test.ts",
      "src/openworkflow/namespace.test.ts",
      "src/openworkflow/enqueue-{follow-up-if-tip-ahead,repository-ingestion}.test.ts",
      "src/openworkflow/workflows/*-workflow-discovery.test.ts",
      "src/openworkflow/workflows/*-sync-{content,entity,space}.test.ts",
      "src/openworkflow/workflows/repository-ingestion*.test.ts",
      "src/openworkflow/workflows/slack-mention-agent.test.ts",
    ],
  },
})
