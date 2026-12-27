import { HttpResponse, http } from "msw"

/** True for a request to this path of the Azure DevOps connector routes. */
export const azureDevOpsPath =
  (path: string) =>
  ({ request }: { request: Request }) =>
    new URL(request.url).pathname.endsWith(
      `/api/v1/connectors/azure-devops${path}`,
    )

/** The projects of the story organization. */
export const AZURE_DEVOPS_STORY_PROJECTS = [
  { id: "5c1f0a52-3a0e-4d0b-9f0c-6a1f2b3c4d5e", name: "Storefront" },
  { id: "8d2e1b63-4b1f-4e1c-8a1d-7b2a3c4d5e6f", name: "Mobile app" },
  { id: "9e3f2c74-5c2a-4f2d-9b2e-8c3b4d5e6f7a", name: "Platform operations" },
]

export const azureDevOpsSetupHandler = (isConfigured = true) =>
  http.get(azureDevOpsPath("/setup"), () => HttpResponse.json({ isConfigured }))

export const azureDevOpsOrganizationsHandler = (
  organizations: string[] = ["acme", "acme-labs"],
) =>
  http.get(azureDevOpsPath("/organizations"), () =>
    HttpResponse.json({ organizations }),
  )

/** The other story organization has no projects. */
export const azureDevOpsProjectsHandler = () =>
  http.get(azureDevOpsPath("/projects"), ({ request }) =>
    HttpResponse.json({
      projects:
        new URL(request.url).searchParams.get("organization") === "acme"
          ? AZURE_DEVOPS_STORY_PROJECTS
          : [],
    }),
  )
