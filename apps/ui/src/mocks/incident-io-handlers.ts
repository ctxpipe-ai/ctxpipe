import { HttpResponse, http } from "msw"

import type {
  IncidentIoConnectorStatus,
  IncidentIoSeverity,
} from "@/features/connectors/queries/incident-io-connector"

/** The severities of the story organization, most severe first. */
const INCIDENT_IO_STORY_SEVERITIES: IncidentIoSeverity[] = [
  { id: "01SEVCRITICAL", name: "Critical" },
  { id: "01SEVMAJOR", name: "Major" },
  { id: "01SEVMINOR", name: "Minor" },
]

export const incidentIoStoryStatus = (
  overrides: Partial<IncidentIoConnectorStatus> = {},
): IncidentIoConnectorStatus => ({
  status: "installed",
  organizationSlug: "acme",
  webhookUrl:
    "https://app.example.com/api/v1/webhook/incident-io/con_story_incident_io",
  webhookConfigured: false,
  problem: null,
  ...overrides,
})

export function incidentIoStatusHandler(status: IncidentIoConnectorStatus) {
  return http.get(
    ({ request }) =>
      new URL(request.url).pathname.endsWith(
        "/api/v1/connectors/incident-io/status",
      ),
    () => HttpResponse.json(status),
  )
}

/** The severity list of the scope picker. */
export const incidentIoSeveritiesHandler = http.get(
  ({ request }) =>
    new URL(request.url).pathname.endsWith(
      "/api/v1/connectors/incident-io/severities",
    ),
  () => HttpResponse.json({ items: INCIDENT_IO_STORY_SEVERITIES }),
)
