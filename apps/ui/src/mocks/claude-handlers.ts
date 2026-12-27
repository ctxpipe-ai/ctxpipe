import { HttpResponse, http } from "msw"

import type { ClaudeCatalog } from "@/features/connectors/queries/claude-connector"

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
  next: null,
}

/** The list in one part, or in two parts with `second`. */
export function claudeCatalogHandler(
  catalog = claudeStoryCatalog,
  second?: ClaudeCatalog,
) {
  return http.get(
    ({ request }) =>
      new URL(request.url).pathname.endsWith(
        "/api/v1/connectors/claude/catalog",
      ),
    ({ request }) =>
      HttpResponse.json(
        second && new URL(request.url).searchParams.has("cursor")
          ? second
          : catalog,
      ),
  )
}
