import { HttpResponse, http } from "msw"

import type { BitbucketConnectorStatus } from "@/features/connectors/queries/bitbucket-connector"

export const bitbucketStoryStatus = (
  overrides: Partial<BitbucketConnectorStatus> = {},
): BitbucketConnectorStatus => ({
  status: "installed",
  repository: "acme/web",
  webhookUrl:
    "https://app.example.com/api/v1/webhook/bitbucket/con_story_bitbucket",
  webhookConfigured: false,
  ...overrides,
})

export const bitbucketCatalogHandler = http.get(
  ({ request }) =>
    new URL(request.url).pathname.endsWith(
      "/api/v1/connectors/bitbucket/catalog",
    ),
  () =>
    HttpResponse.json({
      repositories: ["acme/web", "acme/api"],
    }),
)

/** Answers each status read with the current value of `status`. */
export function bitbucketStatusHandler(status: () => BitbucketConnectorStatus) {
  return http.get(
    ({ request }) =>
      new URL(request.url).pathname.endsWith(
        "/api/v1/connectors/bitbucket/status",
      ),
    () => HttpResponse.json(status()),
  )
}
