import { HttpResponse, http } from "msw"

/** True for a request to this path of the SharePoint connector routes. */
export const sharePointPath =
  (path: string) =>
  ({ request }: { request: Request }) =>
    new URL(request.url).pathname.endsWith(
      `/api/v1/connectors/sharepoint${path}`,
    )

export const SHAREPOINT_STORY_APPLICATION_ID =
  "5c1f0a52-3a0e-4d0b-9f0c-6a1f2b3c4d5e"

/** The site of the stories, with its document libraries. */
export const SHAREPOINT_STORY_SITE = {
  id: "acme.sharepoint.com,8d2e1b63-4b1f-4e1c-8a1d-7b2a3c4d5e6f,9e3f2c74-5c2a-4f2d-9b2e-8c3b4d5e6f7a",
  name: "Company handbook",
  libraries: [
    { id: "b!AcmeHandbookDocumentsLibrary", name: "Documents" },
    { id: "b!AcmeHandbookPoliciesLibrary0", name: "Policies" },
  ],
}

export const SHAREPOINT_STORY_FOLDERS = [
  { id: "01SPECS00001", name: "Specs" },
  { id: "01MINUTES001", name: "Meeting minutes" },
]

export const sharePointSetupHandler = (isConfigured = true) =>
  http.get(sharePointPath("/setup"), () => HttpResponse.json({ isConfigured }))

/** Null for a site that nobody granted to ctxpipe. */
export const sharePointSiteHandler = (
  site: typeof SHAREPOINT_STORY_SITE | null = SHAREPOINT_STORY_SITE,
) =>
  http.get(sharePointPath("/site"), () =>
    HttpResponse.json({
      applicationId: SHAREPOINT_STORY_APPLICATION_ID,
      site,
    }),
  )

export const sharePointFoldersHandler = () =>
  http.get(sharePointPath("/folders"), () =>
    HttpResponse.json({ folders: SHAREPOINT_STORY_FOLDERS }),
  )
