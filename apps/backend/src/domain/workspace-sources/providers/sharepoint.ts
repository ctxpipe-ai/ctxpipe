import { z } from "zod"

import type { SourceScopeDefinition } from "./scope.js"

/**
 * The most sites in one SharePoint source. Each site is at least one request
 * in each sync, and an administrator grants each site by hand.
 */
export const SHAREPOINT_SOURCE_MAX_SITES = 25
/** The most document libraries of one site in a source. */
const SHAREPOINT_SITE_MAX_LIBRARIES = 20

const GUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"

/**
 * The id of a site in Microsoft Graph: its host, the id of its site
 * collection, and its own id
 * (https://learn.microsoft.com/en-us/graph/api/resources/site). It is a part
 * of the request path. A host with `-my` holds personal OneDrive folders,
 * which ctxpipe does not read.
 */
export const sharePointSiteIdSchema = z
  .string()
  .regex(
    new RegExp(
      `^(?![a-z0-9-]*-my\\.)[a-z0-9][a-z0-9-]{0,62}\\.sharepoint\\.com,${GUID},${GUID}$`,
    ),
    "Use the id of a SharePoint site",
  )

/** The id of a document library (a drive). It is a part of the request path. */
export const sharePointDriveIdSchema = z
  .string()
  .regex(/^b![\w-]{20,200}$/, "Use the id of a SharePoint document library")

/** The id of a folder or a file. It is a part of the request path. */
export const sharePointItemIdSchema = z
  .string()
  .regex(/^[A-Z0-9]{10,100}$/, "Use the id of a SharePoint folder")

/**
 * It names a folder in the Workspace repository, so that folder stays when
 * SharePoint has a new name. The source file is in Git, so a name has no email
 * address: the connector route gives each name without them.
 */
const nameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(
    (name) => !/[\w.%+-](?:@|%(?:25)*40)[\w-]+\.[a-z]{2}/i.test(name),
    "Remove the email address from the name",
  )

const isUnique = (items: readonly string[]) =>
  new Set(items).size === items.length

export const sharePointSourceScopeSchema = z
  .object({
    sites: z
      .array(
        z
          .object({
            id: sharePointSiteIdSchema,
            name: nameSchema,
            /** Whether ctxpipe reads the published pages of the site. */
            pages: z.boolean(),
            libraries: z
              .array(
                z
                  .object({
                    id: sharePointDriveIdSchema,
                    name: nameSchema,
                    /** Set to read only this folder of the library. */
                    folder: z
                      .object({ id: sharePointItemIdSchema, name: nameSchema })
                      .strict()
                      .optional(),
                  })
                  .strict(),
              )
              .max(
                SHAREPOINT_SITE_MAX_LIBRARIES,
                `Select at most ${SHAREPOINT_SITE_MAX_LIBRARIES} document libraries of a site`,
              )
              .refine(
                (libraries) => isUnique(libraries.map(({ id }) => id)),
                "List each document library one time",
              ),
          })
          .strict()
          .refine(
            (site) => site.pages || site.libraries.length > 0,
            "Select the pages or a document library of each site",
          ),
      )
      .min(1, "Select at least one SharePoint site")
      .max(
        SHAREPOINT_SOURCE_MAX_SITES,
        `Select at most ${SHAREPOINT_SOURCE_MAX_SITES} SharePoint sites`,
      )
      .refine(
        (sites) => isUnique(sites.map(({ id }) => id)),
        "List each SharePoint site one time",
      ),
  })
  .strict()

export type SharePointSourceScope = z.infer<typeof sharePointSourceScopeSchema>

/** The SharePoint source scope: the pages and libraries of selected sites. */
export const sharePointSourceScope: SourceScopeDefinition<
  SharePointSourceScope,
  "sharepoint"
> = {
  connectionType: "sharepoint",
  syncsContent: true,
  label: "SharePoint",
  schema: sharePointSourceScopeSchema,
  summarize: ({ sites }) =>
    `${sites.length} SharePoint ${sites.length === 1 ? "site" : "sites"}`,
}
