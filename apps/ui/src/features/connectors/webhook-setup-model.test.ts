import { describe, expect, it } from "vitest"

import {
  getWebhookCardCtaLabel,
  getWebhookSetupStep,
} from "./webhook-setup-model"

const installed = { status: "installed" as const, webhookConfigured: true }
const noProgress = { workspacesDone: false, replaceWebhook: false }

describe("getWebhookSetupStep", () => {
  it("starts at connect without a connection, and after a revoke", () => {
    expect(getWebhookSetupStep(undefined, noProgress)).toBe("connect")
    expect(
      getWebhookSetupStep({ ...installed, status: "revoked" }, noProgress),
    ).toBe("connect")
  })

  it("asks for the webhook until it is saved; there is no skip", () => {
    const noWebhook = { ...installed, webhookConfigured: false }
    expect(getWebhookSetupStep(noWebhook, noProgress)).toBe("webhook")
    expect(getWebhookSetupStep(installed, noProgress)).toBe("workspaces")
  })

  it("asks for the webhook again when the admin replaces its secret", () => {
    expect(
      getWebhookSetupStep(installed, { ...noProgress, replaceWebhook: true }),
    ).toBe("webhook")
  })

  it("is done after the Workspaces step", () => {
    expect(
      getWebhookSetupStep(installed, { ...noProgress, workspacesDone: true }),
    ).toBe("done")
  })
})

describe("getWebhookCardCtaLabel", () => {
  it("asks for a reconnect, then for the webhook, then offers Manage", () => {
    expect(
      getWebhookCardCtaLabel("Buildkite", { ...installed, status: "revoked" }),
    ).toBe("Reconnect Buildkite")
    expect(
      getWebhookCardCtaLabel("Buildkite", {
        ...installed,
        webhookConfigured: false,
      }),
    ).toBe("Add the webhook")
    // As on the other cards: Manage opens the Workspaces step.
    expect(getWebhookCardCtaLabel("Buildkite", installed)).toBe("Manage")
  })
})
