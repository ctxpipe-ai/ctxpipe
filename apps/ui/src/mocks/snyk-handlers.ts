import { HttpResponse, http } from "msw"

import type { SnykConnectorStatus } from "@/features/connectors/queries/snyk-connector"

const ACME = "0a000000-0000-4000-8000-00000000000a"
const ACME_MOBILE = "0a000000-0000-4000-8000-00000000000b"

/** One project of a Snyk organization, as the source scope holds it. */
const project = (index: number, name: string, organization = ACME) => ({
  id: `0b000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  organization,
  name,
})

/** The projects that the story connection can read. */
export const snykStoryProjects = {
  web: project(1, "acme/web:package.json"),
  payments: project(2, "acme/payments:pom.xml"),
  image: project(3, "acme/payments:Dockerfile"),
  mobile: project(4, "acme/mobile:Podfile", ACME_MOBILE),
}

export const snykStoryStatus = (
  overrides: Partial<SnykConnectorStatus> = {},
): SnykConnectorStatus => ({
  status: "installed",
  region: "SNYK-EU-01",
  ...overrides,
})

const isSnykPath = (request: Request, name: string) =>
  new URL(request.url).pathname.endsWith(`/api/v1/connectors/snyk/${name}`)

export function snykStatusHandler(status: SnykConnectorStatus) {
  return http.get(
    ({ request }) => isSnykPath(request, "status"),
    () => HttpResponse.json(status),
  )
}

export const snykOrganizationsHandler = () =>
  http.get(
    ({ request }) => isSnykPath(request, "organizations"),
    () =>
      HttpResponse.json({
        items: [
          { id: ACME, name: "Acme" },
          { id: ACME_MOBILE, name: "Acme Mobile" },
        ],
        truncated: false,
      }),
  )

export const snykProjectsHandler = (
  projects = Object.values(snykStoryProjects),
) =>
  http.get(
    ({ request }) => isSnykPath(request, "projects"),
    ({ request }) => {
      const organization = new URL(request.url).searchParams.get(
        "organizationId",
      )
      return HttpResponse.json({
        items: projects
          .filter((item) => item.organization === organization)
          .map(({ id, name }) => ({ id, name })),
        truncated: false,
      })
    },
  )
