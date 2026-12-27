import { describe, expect, it } from "vitest"

import {
  getIncidentIoCardCtaLabel,
  getIncidentIoSetupStep,
} from "./incident-io-setup-model"

const installed = { status: "installed" as const, webhookConfigured: true }
const noProgress = { workspacesDone: false, replaceWebhook: false }

describe("getIncidentIoSetupStep", () => {
  it("starts at connect without a connection, and after a revoke", () => {
    expect(getIncidentIoSetupStep(undefined, noProgress)).toBe("connect")
    expect(
      getIncidentIoSetupStep({ ...installed, status: "revoked" }, noProgress),
    ).toBe("connect")
  })

  it("asks for the webhook until it is saved; there is no skip", () => {
    const noWebhook = { ...installed, webhookConfigured: false }
    expect(getIncidentIoSetupStep(noWebhook, noProgress)).toBe("webhook")
    expect(getIncidentIoSetupStep(installed, noProgress)).toBe("workspaces")
  })

  it("asks for the webhook again when the admin replaces its secret", () => {
    expect(
      getIncidentIoSetupStep(installed, {
        ...noProgress,
        replaceWebhook: true,
      }),
    ).toBe("webhook")
  })

  it("is done after the Workspaces step", () => {
    expect(
      getIncidentIoSetupStep(installed, {
        ...noProgress,
        workspacesDone: true,
      }),
    ).toBe("done")
  })
})

describe("getIncidentIoCardCtaLabel", () => {
  it("asks for a reconnect, then for the webhook, then offers Manage", () => {
    expect(getIncidentIoCardCtaLabel({ ...installed, status: "revoked" })).toBe(
      "Reconnect incident.io",
    )
    expect(
      getIncidentIoCardCtaLabel({ ...installed, webhookConfigured: false }),
    ).toBe("Add the webhook")
    // As on the other cards: Manage opens the Workspaces step.
    expect(getIncidentIoCardCtaLabel(installed)).toBe("Manage")
  })
})
