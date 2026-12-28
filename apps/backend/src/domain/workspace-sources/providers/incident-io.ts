import { z } from "zod"

import type { SourceScopeDefinition } from "./scope.js"

/**
 * The permissions of the API key (ADR-088): the role that `GET /v1/identity`
 * gives, and the name that the API key page of incident.io shows. The backend
 * checks them at connect; the setup lists them.
 */
export const INCIDENT_IO_REQUIRED_ROLES = [
  { role: "viewer", name: "View data" },
  { role: "catalog_viewer", name: "View catalog" },
] as const

/**
 * The webhook events that change a mirrored file. The setup lists them, and
 * the webhook route skips each other event. A public incident that becomes
 * private sends a private event, and the sync then removes its files.
 */
export const INCIDENT_IO_WEBHOOK_EVENTS = [
  "public_incident.incident_created_v2",
  "public_incident.incident_updated_v2",
  "public_incident.follow_up_created_v2",
  "public_incident.follow_up_updated_v2",
  "public_incident.postmortem_document_status_updated_v1",
  "private_incident.incident_updated_v2",
] as const

/**
 * The most severities in one incident.io source. Each severity adds at least
 * one incident list request to each sync, and incident.io allows 60 of these
 * requests a minute. An organization has about five severities.
 */
export const INCIDENT_IO_SOURCE_MAX_SEVERITIES = 20

/** An incident.io id, for example `01FCNDV6P870EA6S7TK1DSYDG0`. It is also a path segment. */
export const incidentIoIdSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9_-]{1,64}$/,
    "Use an incident.io id, for example 01FCNDV6P870EA6S7TK1DSYDG0",
  )

export const incidentIoSourceScopeSchema = z
  .object({
    /** The severities whose incidents sync (ADR-088). */
    severities: z
      .array(incidentIoIdSchema)
      .min(1, "Select at least one incident.io severity")
      .max(
        INCIDENT_IO_SOURCE_MAX_SEVERITIES,
        `Select at most ${INCIDENT_IO_SOURCE_MAX_SEVERITIES} incident.io severities`,
      )
      .refine(
        (ids) => new Set(ids).size === ids.length,
        "List each severity one time",
      ),
  })
  .strict()

export type IncidentIoSourceScope = z.infer<typeof incidentIoSourceScopeSchema>

/** The incident.io source scope: a set of severity ids. */
export const incidentIoSourceScope: SourceScopeDefinition<
  IncidentIoSourceScope,
  "incident-io"
> = {
  connectionType: "incident-io",
  syncsContent: true,
  label: "incident.io",
  schema: incidentIoSourceScopeSchema,
  summarize: ({ severities }) =>
    `${severities.length} incident.io ${severities.length === 1 ? "severity" : "severities"}`,
}
