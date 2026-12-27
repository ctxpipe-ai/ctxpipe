import { z } from "zod"

import type { SourceScopeDefinition } from "./scope.js"

/**
 * The most projects in one Azure DevOps source. Each project is at least two
 * requests in each sync, and Azure DevOps limits the use of one person.
 */
export const AZURE_DEVOPS_SOURCE_MAX_PROJECTS = 50

/** What ctxpipe can read of a project. */
export const AZURE_DEVOPS_CONTENT = ["work-items", "wiki"] as const

/**
 * The name of an Azure DevOps organization. It is a part of the request path
 * and of the repository path, so it can hold only what Microsoft allows:
 * letters, digits and hyphens, at most 50
 * (https://learn.microsoft.com/en-us/azure/devops/organizations/settings/naming-restrictions).
 * The name has no upper case here: Azure DevOps does not see a difference,
 * but a path does.
 */
export const azureDevOpsOrganizationSchema = z
  .string()
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/,
    "Use the name of an Azure DevOps organization in lower case, for example acme",
  )

/** A project id. It stays when the project gets a new name. */
const azureDevOpsProjectIdSchema = z
  .string()
  .regex(
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
    "Use the id of an Azure DevOps project",
  )

const isUnique = (items: readonly string[]) =>
  new Set(items).size === items.length

export const azureDevOpsSourceScopeSchema = z
  .object({
    organization: azureDevOpsOrganizationSchema,
    projects: z
      .array(
        z
          .object({
            id: azureDevOpsProjectIdSchema,
            /**
             * It names the folder of the project in the Workspace repository,
             * so the folder stays when the project gets a new name.
             */
            name: z.string().trim().min(1).max(64),
            include: z
              .array(z.enum(AZURE_DEVOPS_CONTENT))
              .min(1, "Select work items, the wiki, or both")
              .refine(isUnique, "List each kind of content one time"),
          })
          .strict(),
      )
      .min(1, "Select at least one Azure DevOps project")
      .max(
        AZURE_DEVOPS_SOURCE_MAX_PROJECTS,
        `Select at most ${AZURE_DEVOPS_SOURCE_MAX_PROJECTS} Azure DevOps projects`,
      )
      .refine(
        (projects) => isUnique(projects.map((project) => project.id)),
        "List each Azure DevOps project one time",
      ),
  })
  .strict()

export type AzureDevOpsSourceScope = z.infer<
  typeof azureDevOpsSourceScopeSchema
>

/** The Azure DevOps source scope: projects of one organization. */
export const azureDevOpsSourceScope: SourceScopeDefinition<
  AzureDevOpsSourceScope,
  "azure-devops"
> = {
  connectionType: "azure-devops",
  syncsContent: true,
  label: "Azure DevOps",
  schema: azureDevOpsSourceScopeSchema,
  summarize: ({ organization, projects }) =>
    `${projects.length} Azure DevOps ${projects.length === 1 ? "project" : "projects"} of ${organization}`,
}
