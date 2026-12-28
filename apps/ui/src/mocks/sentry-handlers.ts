import { HttpResponse, http } from "msw"

import type {
  SentryConnectorStatus,
  SentryProject,
} from "@/features/connectors/queries/sentry-connector"

/** The projects that the story connection can read. */
const SENTRY_STORY_PROJECTS: SentryProject[] = [
  { slug: "web-app", name: "Web App" },
  { slug: "api", name: "API" },
  { slug: "checkout", name: "Checkout" },
]

export const sentryStoryStatus = (
  overrides: Partial<SentryConnectorStatus> = {},
): SentryConnectorStatus => ({
  status: "installed",
  organizationSlug: "acme",
  webhookUrl: "https://app.example.com/api/v1/webhook/sentry/con_8s2k4m9x1q7d",
  ...overrides,
})

export function sentryStatusHandler(status: SentryConnectorStatus) {
  return http.get(
    ({ request }) =>
      new URL(request.url).pathname.endsWith(
        "/api/v1/connectors/sentry/status",
      ),
    () => HttpResponse.json(status),
  )
}

/** The project list of the scope picker: one response for the organization. */
export const sentryProjectsHandler = http.get(
  ({ request }) =>
    new URL(request.url).pathname.endsWith(
      "/api/v1/connectors/sentry/projects",
    ),
  () => HttpResponse.json({ items: SENTRY_STORY_PROJECTS, truncated: false }),
)
