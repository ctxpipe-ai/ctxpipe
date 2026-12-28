/** A public incident as `GET /v2/incidents` gives it, with made-up data. */
export function incidentIoApiIncident(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "01INC1",
    reference: "INC-1",
    name: "Checkout is down",
    summary: "The payment API gave errors.",
    permalink: "https://app.incident.io/acme/incidents/1",
    visibility: "public",
    mode: "standard",
    created_at: "2026-10-14T08:00:00.5Z",
    updated_at: "2026-10-14T10:00:00Z",
    last_activity_at: "2026-10-14T10:00:00Z",
    severity: { id: "01SEV1", name: "Critical", rank: 3 },
    incident_status: { name: "Closed", category: "closed" },
    incident_type: { name: "Production" },
    incident_timestamp_values: [
      {
        incident_timestamp: { id: "01TS1", name: "Fixed at", rank: 1 },
        value: { value: "2026-10-14T09:00:00Z" },
      },
      { incident_timestamp: { id: "01TS2", name: "Closed at", rank: 2 } },
    ],
    incident_role_assignments: [
      {
        role: { id: "01ROLE1", role_type: "lead", name: "Incident Lead" },
        assignee: {
          id: "01USER1",
          name: "Robin Lee",
          email: "robin@example.com",
        },
      },
      {
        role: { id: "01ROLE2", role_type: "reporter", name: "Reporter" },
        assignee: { id: "01USER2", name: "Sam Doe" },
      },
    ],
    custom_field_entries: [
      {
        custom_field: { id: "01FIELD1", name: "Affected services" },
        values: [
          { value_catalog_entry: { id: "01SVC1", name: "Checkout API" } },
        ],
      },
      {
        custom_field: { id: "01FIELD2", name: "Affected customer" },
        values: [{ value_catalog_entry: { id: "01CUST1", name: "Globex" } }],
      },
    ],
    team_ids: ["01TEAM1"],
    postmortem_document_ids: [],
    creator: { user: { id: "01USER2", name: "Sam Doe" } },
    slack_channel_id: "C1",
    slack_team_id: "T1",
    ...overrides,
  }
}

export function incidentIoApiFollowUp(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "01FU1",
    incident_id: "01INC1",
    title: "Add a retry",
    description: "Write to robin@example.com first.",
    status: "outstanding",
    labels: [],
    created_at: "2026-10-14T09:00:00Z",
    updated_at: "2026-10-14T09:00:00Z",
    assignee: { id: "01USER1", name: "Robin Lee", email: "robin@example.com" },
    priority: { id: "01PRIO1", name: "Urgent", rank: 1 },
    external_issue_reference: {
      issue_name: "ENG-42",
      issue_permalink: "https://linear.app/acme/issue/ENG-42/add-a-retry",
      provider: "linear",
    },
    ...overrides,
  }
}

export function incidentIoApiPostmortem(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "01DOC1",
    incident_id: "01INC1",
    title: "Checkout is down",
    status: "completed",
    type: "in_app",
    document_url:
      "https://app.incident.io/acme/incidents/1/post-mortems/01DOC1",
    exported_urls: [],
    editors: [],
    created_at: "2026-10-15T09:00:00Z",
    updated_at: "2026-10-15T10:00:00Z",
    ...overrides,
  }
}

/** The catalog types: a service, a team, and a type that ctxpipe skips. */
export const incidentIoApiCatalogTypes = [
  {
    id: "01TYPESVC",
    name: "Service",
    categories: ["service"],
    schema: {
      version: 1,
      attributes: [
        { id: "a_repo", name: "Repository", mode: "api", type: "String" },
        { id: "a_owner", name: "Owner", mode: "", type: "String" },
        { id: "a_back", name: "Incidents", mode: "backlink", type: "String" },
      ],
    },
  },
  {
    id: "01TYPETEAM",
    name: "Team",
    categories: [],
    is_team_type: true,
    schema: { version: 1, attributes: [] },
  },
  {
    id: "01TYPECUST",
    name: "Customer",
    categories: ["customer"],
    schema: { version: 1, attributes: [] },
  },
]

export const incidentIoApiCatalogEntries: Record<string, unknown[]> = {
  "01TYPESVC": [
    {
      id: "01SVC1",
      name: "Checkout API",
      aliases: ["robin@example.com"],
      attribute_values: {
        a_repo: { value: { label: "https://github.com/acme/checkout-api" } },
        a_owner: {
          array_value: [{ label: "Payments" }, { label: "robin@example.com" }],
        },
        a_back: { array_value: [{ label: "INC-9" }] },
      },
    },
    { id: "01SVC2", name: "Not named", aliases: [], attribute_values: {} },
  ],
  "01TYPETEAM": [
    { id: "01TEAMENTRY1", name: "Payments", aliases: [], attribute_values: {} },
  ],
}

export const incidentIoApiTeams = [
  {
    id: "01TEAM1",
    name: "Payments",
    catalog_entry: { id: "01TEAMENTRY1", name: "Payments" },
    members: [{ id: "01USER1", name: "Robin Lee", email: "robin@example.com" }],
  },
]
