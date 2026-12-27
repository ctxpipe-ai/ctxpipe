import { z } from "zod"

import type { SourceScopeDefinition } from "./scope.js"

/**
 * The Datadog sites that a connection can use (ADR-087), from
 * https://docs.datadoghq.com/getting_started/site/. The site selects the host
 * that gets the access token, so it comes only from this list. The US
 * government sites are not here: they have no v3 entity schema.
 */
export const DATADOG_SITES = {
  "datadoghq.com": { label: "US1", appUrl: "https://app.datadoghq.com" },
  "us3.datadoghq.com": { label: "US3", appUrl: "https://us3.datadoghq.com" },
  "us5.datadoghq.com": { label: "US5", appUrl: "https://us5.datadoghq.com" },
  "datadoghq.eu": { label: "EU1", appUrl: "https://app.datadoghq.eu" },
  "ap1.datadoghq.com": { label: "AP1", appUrl: "https://ap1.datadoghq.com" },
  "ap2.datadoghq.com": { label: "AP2", appUrl: "https://ap2.datadoghq.com" },
  "uk1.datadoghq.com": { label: "UK1", appUrl: "https://uk1.datadoghq.com" },
} as const

export type DatadogSite = keyof typeof DATADOG_SITES

export const datadogSiteSchema = z.enum(
  Object.keys(DATADOG_SITES) as [DatadogSite, ...DatadogSite[]],
)

/**
 * The scopes of the access token. The backend checks each one at connect;
 * the setup lists them.
 */
export const DATADOG_REQUIRED_SCOPES = [
  "apm_service_catalog_read",
  "monitors_read",
  "slos_read",
  "notebooks_read",
] as const

export type DatadogScopeName = (typeof DATADOG_REQUIRED_SCOPES)[number]

/**
 * The caps of one Datadog source. Each team and each service adds three lists
 * to each sync, and each notebook adds one request. Datadog limits the API
 * requests of one organization.
 */
export const DATADOG_SOURCE_MAX_TEAMS = 20
export const DATADOG_SOURCE_MAX_SERVICES = 50
export const DATADOG_SOURCE_MAX_NOTEBOOKS = 50

/**
 * A team or a service, as the value of a Datadog tag (`team:payments`). A
 * comma separates tags in a request, so it is not in a name.
 */
export const datadogNameSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,99}$/,
    "Use the name as Datadog shows it in a tag, for example payments-api",
  )

const names = (what: string, max: number) =>
  z
    .array(datadogNameSchema)
    .max(max, `Select at most ${max} Datadog ${what}s`)
    .refine(
      (list) =>
        new Set(list.map((name) => name.toLowerCase())).size === list.length,
      `List each ${what} one time`,
    )

export const datadogSourceScopeSchema = z
  .object({
    /** Teams whose services, monitors, and SLOs sync. */
    teams: names("team", DATADOG_SOURCE_MAX_TEAMS).optional(),
    /** Services that sync with their monitors and SLOs. */
    services: names("service", DATADOG_SOURCE_MAX_SERVICES).optional(),
    /** The ids of the notebooks that sync. */
    notebooks: z
      .array(z.number().int().positive())
      .max(
        DATADOG_SOURCE_MAX_NOTEBOOKS,
        `Select at most ${DATADOG_SOURCE_MAX_NOTEBOOKS} Datadog notebooks`,
      )
      .refine(
        (ids) => new Set(ids).size === ids.length,
        "List each notebook one time",
      )
      .optional(),
  })
  .strict()
  .refine(
    ({ teams = [], services = [], notebooks = [] }) =>
      teams.length + services.length + notebooks.length > 0,
    "Select at least one team, service, or notebook",
  )

export type DatadogSourceScope = z.infer<typeof datadogSourceScopeSchema>

const count = (n: number, one: string) =>
  n ? [`${n} ${one}${n === 1 ? "" : "s"}`] : []

/** The Datadog source scope: teams, services, and notebooks. */
export const datadogSourceScope: SourceScopeDefinition<
  DatadogSourceScope,
  "datadog"
> = {
  connectionType: "datadog",
  syncsContent: true,
  label: "Datadog",
  schema: datadogSourceScopeSchema,
  summarize: ({ teams = [], services = [], notebooks = [] }) =>
    [
      ...count(teams.length, "team"),
      ...count(services.length, "service"),
      ...count(notebooks.length, "notebook"),
    ].join(", "),
}
