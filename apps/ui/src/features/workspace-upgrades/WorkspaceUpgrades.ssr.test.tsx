import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { SettingsRows } from "@/features/workspaces/settings/SettingsRows"
import {
  upgradeItemFixture,
  upgradesFixture,
} from "@/mocks/workspace-upgrades-handlers"

import {
  workspaceUpgradeModeOptions,
  workspaceUpgradesOptions,
} from "./queries"
import { useUpgradeGroups } from "./use-upgrade-groups"
import { WorkspaceUpgrades } from "./WorkspaceUpgrades"

function Row(props: { waiting: string[] }) {
  return (
    <SettingsRows defaultExpandedKeys={["upgrades"]}>
      <WorkspaceUpgrades
        orgSlug="acme"
        workspaceSlug="docs"
        upgrades={useUpgradeGroups("acme", "docs")}
        accessBack={new Set()}
        waiting={new Set(props.waiting)}
      />
    </SettingsRows>
  )
}

/** The open Upgrades row of an owner, with one re-ingestion to start. */
function markup(waiting: string[]) {
  const client = new QueryClient()
  client.setQueryData(
    workspaceUpgradesOptions("acme", "docs").queryKey,
    upgradesFixture(
      [upgradeItemFixture({ key: "reingest-3", kind: "reingest" })],
      { formatVersion: 3 },
    ),
  )
  client.setQueryData(workspaceUpgradeModeOptions("acme", "docs").queryKey, {
    mode: "manual",
    reason: null,
  })
  client.setQueryData(["organization-member-role", "acme"], { role: "owner" })
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <Row waiting={waiting} />
    </QueryClientProvider>,
  )
}

describe("WorkspaceUpgrades", () => {
  it("offers the start of an upgrade that needs the user", () => {
    const html = markup([])
    expect(html).toContain("Needs you")
    expect(html).toMatch(/<button[^>]*>[^<]*(<[^>]*>)*Start/)
  })

  it("offers no start while the upgrade waits for another fix", () => {
    const html = markup(["reingest-3"])
    expect(html).toContain("Waiting")
    expect(html).toContain(
      "You can start it after the check or the fix at the top of this page.",
    )
    expect(html).not.toContain("Needs you: ")
    expect(html).not.toMatch(/<button[^>]*>[^<]*(<[^>]*>)*Start/)
  })
})
