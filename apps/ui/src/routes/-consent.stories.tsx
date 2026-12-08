import { HttpResponse, http } from "msw"
import { expect, userEvent, waitFor, within } from "storybook/test"

import type { StoryRouteParams } from "../../.storybook/decorators/with-story-route"
import preview from "../../.storybook/preview"
import {
  organizationFullWithOrgHandler,
  authConfigHandler,
  organizationListHandler,
} from "../mocks/handlers"
import { ConsentPage } from "./[.]auth.consent"

/** The headers of each consent request that the page sends. */
const consentRequests: { organizations: string | null; body: unknown }[] = []

const meta = preview.meta({
  title: "Pages/OAuth consent",
  tags: ["page"],
  component: ConsentPage,
  beforeEach: ({ msw }) => {
    msw.use(
      authConfigHandler,
      http.get("*/.auth/api/v1/auth/get-session", () =>
        HttpResponse.json({
          session: {
            id: "storybook-session",
            userId: "user_storybook",
            activeOrganizationId: "org_north",
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          },
          user: {
            id: "user_storybook",
            email: "maya.chen@northlabs.dev",
            name: "Storybook User",
            emailVerified: true,
            onboardingCompletedAt: "2025-01-01T00:00:00.000Z",
          },
        }),
      ),
      organizationListHandler([
        { id: "org_north", name: "North Labs", slug: "north-labs" },
        {
          id: "org_harbor",
          name: "Harbor Systems",
          slug: "harbor-systems",
        },
      ]),
      organizationFullWithOrgHandler,
      // The name that the client gave when it registered itself.
      http.get("*/.auth/api/v1/auth/oauth2/public-client", () =>
        HttpResponse.json({
          client_id: "kq3VbT0aYpL9mR2xWfN8cD5hJ7sE1uZo",
          client_name: "Claude Code",
        }),
      ),
      http.post("*/oauth2/consent", async ({ request }) => {
        consentRequests.push({
          organizations: request.headers.get("x-ctxpipe-oauth-organization"),
          body: await request.json(),
        })
        // A redirect to a fragment of this document: the page stays for
        // the assertions, and it waits as it does before the browser leaves.
        return HttpResponse.json({
          url: `${window.location.href.split("#")[0]}#returned-to-client`,
        })
      }),
    )
  },
  parameters: {
    app: "root",
    layout: "fullscreen",
    route: "/.auth/consent",
    storyRoute: {
      pattern: "flat",
      path: "/.auth/consent",
      search:
        "?client_id=kq3VbT0aYpL9mR2xWfN8cD5hJ7sE1uZo&scope=ctxpipe%3Aread&redirect_uri=http%3A%2F%2Flocalhost%3A53682%2Fcallback",
    } satisfies StoryRouteParams,
    review: { kind: "page" },
  },
})

/**
 * OAuth consent screen, where a user connects Claude Code to read ctxpipe for
 * some organizations: the user ticked a second organization and pressed Allow
 * access, so the button waits while the browser goes back to the app.
 */
export const ConsentSendsTickedOrgs = meta.story({
  parameters: {
    intent:
      "Catches a consent route that sends the wrong organizations or scope. The consent request carries the ticked organizations and the read scope. Not for the consent screen layout.",
  },
  tags: ["required"],
  beforeEach: () => {
    consentRequests.length = 0
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const north = await canvas.findByRole("checkbox", { name: /North Labs/ })
    await expect(north).toBeChecked()
    await userEvent.click(
      canvas.getByRole("checkbox", { name: /Harbor Systems/ }),
    )
    await userEvent.click(canvas.getByRole("button", { name: "Allow access" }))
    await waitFor(() => expect(consentRequests).toHaveLength(1))
    await expect(consentRequests[0]?.organizations).toBe("org_north,org_harbor")
    await expect(consentRequests[0]?.body).toMatchObject({
      accept: true,
      scope: "ctxpipe:read",
    })
  },
})
