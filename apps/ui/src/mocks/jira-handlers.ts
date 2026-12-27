import { HttpResponse, http } from "msw"

import type {
  JiraCatalog,
  JiraConnectorStatus,
} from "@/features/connectors/queries/jira-connector"

const endsWith =
  (path: string) =>
  ({ request }: { request: Request }) =>
    new URL(request.url).pathname.endsWith(path)

/** The projects and custom fields that the story connection can read. */
const JIRA_STORY_CATALOG: JiraCatalog = {
  projects: [
    { key: "ENG", name: "Engineering" },
    { key: "OPS", name: "Operations" },
    { key: "WEB", name: "Website" },
  ],
  customFields: [
    { id: "customfield_10031", name: "Severity" },
    { id: "customfield_10044", name: "Root cause" },
  ],
}

export const jiraStoryStatus = (
  overrides: Partial<JiraConnectorStatus> = {},
): JiraConnectorStatus => ({
  status: "installed",
  isLinked: true,
  siteHost: "acme.atlassian.net",
  provisionStatus: "idle",
  provisionMessage: null,
  ...overrides,
})

export function jiraStatusHandler(status: () => JiraConnectorStatus) {
  return http.get(endsWith("/api/v1/connectors/jira/status"), () =>
    HttpResponse.json(status()),
  )
}

export const jiraCatalogHandler = http.get(
  endsWith("/api/v1/connectors/jira/catalog"),
  () => HttpResponse.json(JIRA_STORY_CATALOG),
)

/** `GET …/capabilities`: the install URL of the Jira app, null when self-hosted. */
export function jiraCapabilitiesHandler(installUrl: string | null) {
  return http.get(endsWith("/api/v1/capabilities"), () =>
    HttpResponse.json({ jiraForgeInstallUrl: installUrl }),
  )
}
