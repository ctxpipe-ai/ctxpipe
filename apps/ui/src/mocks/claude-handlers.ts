import { HttpResponse, http } from "msw"

import type {
  ClaudeCatalog,
  ClaudeConnectorStatus,
} from "@/features/connectors/queries/claude-connector"

export const CLAUDE_STORY_ORGANIZATION = "a1b2c3d4-e5f6-4789-a012-3456789abcde"

/** The shared artifacts that the story connection can read. */
export const claudeStoryCatalog: ClaudeCatalog = {
  organizations: [
    {
      id: CLAUDE_STORY_ORGANIZATION,
      artifacts: [
        { id: "cart_01Checkout", name: "Checkout design options" },
        { id: "cart_01Ledger", name: "Ledger failover runbook" },
        { id: "cart_01Search", name: "Search latency investigation" },
      ],
    },
  ],
  complete: true,
}

export function claudeStatusHandler(status: ClaudeConnectorStatus["status"]) {
  return http.get(
    ({ request }) =>
      new URL(request.url).pathname.endsWith(
        "/api/v1/connectors/claude/status",
      ),
    () => HttpResponse.json({ status }),
  )
}

export function claudeCatalogHandler(catalog = claudeStoryCatalog) {
  return http.get(
    ({ request }) =>
      new URL(request.url).pathname.endsWith(
        "/api/v1/connectors/claude/catalog",
      ),
    () => HttpResponse.json(catalog),
  )
}
