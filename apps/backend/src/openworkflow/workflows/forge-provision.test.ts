import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  saveRegisteredForgeAppId,
  withoutForgeSecrets,
} from "./forge-provision.js"

let workdir: string | undefined

afterEach(() => {
  if (workdir) rmSync(workdir, { recursive: true, force: true })
})

describe("withoutForgeSecrets", () => {
  it("removes the site, the email address and the token of a failed command", () => {
    expect(
      withoutForgeSecrets(
        "Command failed: forge install -s example.atlassian.net -p Jira\nkim@example.com cannot use token-1 on https://example.atlassian.net",
        {
          operatorEmail: "kim@example.com",
          apiToken: "token-1",
          site: "example.atlassian.net",
        },
      ),
    ).toBe(
      "Command failed: forge install -s [site removed] -p Jira\n[email removed] cannot use [token removed] on https://[site removed]",
    )
  })
})

describe("saveRegisteredForgeAppId", () => {
  it("rejects a manifest with no app ID and tells the operator what to do", async () => {
    workdir = mkdtempSync(join(tmpdir(), "forge-app-id-test-"))
    writeFileSync(join(workdir, "manifest.yml"), "app:\n  id: ''\n")
    await expect(
      saveRegisteredForgeAppId({
        product: "confluence",
        orgId: "org_test",
        connectionId: "con_test",
        workdir,
      }),
    ).rejects.toThrow(/no app ID.*Run the Forge setup again/)
  })
})
