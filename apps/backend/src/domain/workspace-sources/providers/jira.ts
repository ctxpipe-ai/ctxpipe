import { z } from "zod"

import type { SourceScopeDefinition } from "./scope.js"

/**
 * The most projects in one Jira source. Each project syncs all its issues,
 * and Jira limits the points that one app can use in each hour (ADR-083).
 */
export const JIRA_SOURCE_MAX_PROJECTS = 50

/** The most custom fields in one Jira source. Each one is read for each issue. */
export const JIRA_SOURCE_MAX_CUSTOM_FIELDS = 20

/** A Jira project key. It is one path segment under `jira/projects/`. */
export const jiraProjectKeySchema = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{1,254}$/, "Use a Jira project key, for example ENG")

const jiraCustomFieldIdSchema = z
  .string()
  .regex(
    /^customfield_[0-9]{1,18}$/,
    "Use the id of a Jira custom field, for example customfield_10042",
  )

const isUnique = (items: readonly string[]) =>
  new Set(items).size === items.length

export const jiraSourceScopeSchema = z
  .object({
    /** Project keys. Each project syncs under `jira/projects/<KEY>/`. */
    projects: z
      .array(jiraProjectKeySchema)
      .min(1, "Select at least one Jira project")
      .max(
        JIRA_SOURCE_MAX_PROJECTS,
        `Select at most ${JIRA_SOURCE_MAX_PROJECTS} Jira projects`,
      )
      .refine(isUnique, "List each project one time"),
    /**
     * The custom fields that the issue files show, by id. Jira field names
     * are not unique, so a name could select the wrong field.
     */
    customFields: z
      .array(jiraCustomFieldIdSchema)
      .max(
        JIRA_SOURCE_MAX_CUSTOM_FIELDS,
        `Select at most ${JIRA_SOURCE_MAX_CUSTOM_FIELDS} Jira custom fields`,
      )
      .refine(isUnique, "List each custom field one time")
      .optional(),
  })
  .strict()

export type JiraSourceScope = z.infer<typeof jiraSourceScopeSchema>

/** The Jira source scope: projects, and the custom fields to show. */
export const jiraSourceScope: SourceScopeDefinition<JiraSourceScope, "jira"> = {
  connectionType: "jira",
  syncsContent: true,
  label: "Jira",
  schema: jiraSourceScopeSchema,
  summarize: ({ projects }) =>
    `${projects.length} Jira project${projects.length === 1 ? "" : "s"}`,
}
