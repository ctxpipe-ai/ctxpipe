import { HttpResponse, http } from "msw"

import type { GitlabConnectorStatus } from "@/features/connectors/queries/gitlab-connector"

export const gitlabStoryStatus = (
  overrides: Partial<GitlabConnectorStatus> = {},
): GitlabConnectorStatus => ({
  status: "installed",
  tokenName: "ctxpipe reader",
  tokenExpiresAt: "2027-06-30",
  webhookUrl: "https://app.example.com/api/v1/webhook/gitlab/con_story_gitlab",
  webhookConfigured: false,
  ...overrides,
})

export const gitlabCatalogHandler = http.get(
  ({ request }) =>
    new URL(request.url).pathname.endsWith("/api/v1/connectors/gitlab/catalog"),
  () =>
    HttpResponse.json({
      projects: ["acme/web", "acme/platform/api"],
      groups: ["acme", "acme/platform"],
    }),
)

/** Answers each status read with the current value of `status`. */
export function gitlabStatusHandler(status: () => GitlabConnectorStatus) {
  return http.get(
    ({ request }) =>
      new URL(request.url).pathname.endsWith(
        "/api/v1/connectors/gitlab/status",
      ),
    () => HttpResponse.json(status()),
  )
}
