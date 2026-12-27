import { HttpResponse, http } from "msw"
import { expect, waitFor, within } from "storybook/test"

import type { StoryRouteParams } from "../../.storybook/decorators/with-story-route"
import preview from "../../.storybook/preview"
import { docsWorkspace } from "../features/workspaces/workspace-fixtures"
import {
  githubInstallationRegisterHandler,
  organizationFullWithOrgHandler,
  signedInHandlers,
} from "../mocks/handlers"
import { workspaceListHandler } from "../mocks/workspace-handlers"
import { ConnectGithubView, WorkspaceReturnView } from "./[.]github.setup"

const meta = preview.meta({
  title: "Pages/GitHub setup",
  tags: ["page"],
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers)
  },
  parameters: {
    app: "root",
    layout: "fullscreen",
    route: "/.github/setup",
    storyRoute: {
      pattern: "flat",
      path: "/.github/setup",
      search: "?installation_id=42&orgSlug=acme",
    } satisfies StoryRouteParams,
    review: { kind: "page" },
  },
})

/**
 * GitHub setup screen after the App install, which registers the installation:
 * the linked GitHub account cannot access the installation, so the page stops
 * and says why. It does not keep the "Registering installation…" spinner.
 */
export const RegistrationRefused = meta.story({
  render: () => (
    <ConnectGithubView installationId={42} selectedOrganizationSlug="acme" />
  ),
  beforeEach: ({ msw }) => {
    msw.use(
      organizationFullWithOrgHandler,
      workspaceListHandler([]),
      githubInstallationRegisterHandler(() =>
        HttpResponse.json(
          {
            error:
              "Your GitHub account cannot access this GitHub App installation",
            message:
              "Your GitHub account cannot access this GitHub App installation",
            why: "github_installation_not_accessible",
          },
          { status: 403 },
        ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const alert = await canvas.findByRole("alert")
    await waitFor(() =>
      expect(alert).toHaveTextContent(
        "Your GitHub account cannot access this GitHub App installation",
      ),
    )
    await expect(
      canvas.queryByText("Registering installation…"),
    ).not.toBeInTheDocument()
    await expect(
      canvas.getByRole("button", { name: "Open Connectors" }),
    ).toBeVisible()
  },
})

/**
 * GitHub setup screen after the App install, on a deployment without a GitHub
 * App client: ctxpipe cannot ask GitHub whether the user can access the
 * installation, so the page points to the organization's own App.
 */
export const AuthorizationUnavailableShowsOwnApp = meta.story({
  render: () => (
    <ConnectGithubView installationId={42} selectedOrganizationSlug="acme" />
  ),
  beforeEach: ({ msw }) => {
    msw.use(
      organizationFullWithOrgHandler,
      workspaceListHandler([]),
      githubInstallationRegisterHandler(() =>
        HttpResponse.json(
          {
            error:
              "This deployment cannot confirm GitHub access. Use your organization's own GitHub App",
            why: "github_authorization_unavailable",
          },
          { status: 403 },
        ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByRole("heading", {
      name: "Use your organization's own GitHub App",
    })
    await expect(
      canvas.getByRole("link", { name: "Open Connectors" }),
    ).toHaveAttribute("href", "/acme/connectors")
    // The page title stands alone: no "GitHub" eyebrow label above it (DESIGN.md).
    await waitFor(() => {
      expect(canvas.queryByText("Repositories")).not.toBeInTheDocument()
      expect(
        canvas.queryByText("GitHub", { exact: true }),
      ).not.toBeInTheDocument()
    })
  },
})

/**
 * GitHub setup screen after the App install, when the user's linked GitHub
 * account does not show access to the installation: the page names the
 * organization and waits for the user to choose **Authorize on GitHub**. It
 * does not go to GitHub without that click, because another person can send
 * this address.
 */
export const AuthorizationRequiredAsksToConfirm = meta.story({
  render: () => (
    <ConnectGithubView installationId={42} selectedOrganizationSlug="acme" />
  ),
  beforeEach: ({ msw }) => {
    msw.use(
      organizationFullWithOrgHandler,
      workspaceListHandler([]),
      githubInstallationRegisterHandler(() =>
        HttpResponse.json(
          {
            error: "Authorize the GitHub App to confirm your access",
            why: "github_authorization_required",
            authorizeUrl:
              "https://github.com/login/oauth/authorize?client_id=Iv1.story&state=gh-installation.story",
          },
          { status: 403 },
        ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByRole("heading", { name: "Confirm your GitHub access" })
    await expect(canvas.getByText("acme")).toBeVisible()
    const authorize = canvas.getByRole("link", { name: "Authorize on GitHub" })
    await expect(authorize).toHaveAttribute(
      "href",
      "https://github.com/login/oauth/authorize?client_id=Iv1.story&state=gh-installation.story",
    )
  },
})

/** The requests of the BlockedPopupReturnsToWorkspace story, in order. */
const returned: { requests: unknown[] } = { requests: [] }

/**
 * GitHub setup screen for a user whose browser blocked the GitHub popup of a
 * read-only Workspace. The App was installed again, so the page registers the
 * new installation, starts a check of the write access, and opens the settings
 * of that Workspace.
 */
export const BlockedPopupReturnsToWorkspace = meta.story({
  tags: ["required"],
  render: () => (
    <WorkspaceReturnView
      installationId={42}
      target={{
        orgSlug: "acme",
        workspaceSlug: "docs",
        connectionId: "con_docs",
        installationId: 41,
      }}
    />
  ),
  beforeEach: ({ msw }) => {
    returned.requests = []
    msw.use(
      organizationFullWithOrgHandler,
      workspaceListHandler([]),
      http.post("*/api/v1/github/installation", async ({ request }) => {
        returned.requests.push(await request.json())
        return HttpResponse.json({ id: "con_docs", installationId: 42 })
      }),
      http.post("*/api/v1/workspaces/docs/check-write-access", () => {
        returned.requests.push("check")
        return HttpResponse.json(docsWorkspace)
      }),
    )
  },
  parameters: {
    storyRoute: { pattern: "orgIndex", orgSlug: "acme" },
    visual: {
      skip: "Behavior test: it ends on another page.",
    },
    intent:
      "Catches a user who loses the Workspace after a trip to GitHub in the same tab. The page goes back to its settings and the access check starts. Not for the popup flow.",
  },
  play: async ({ canvasElement }) => {
    await within(canvasElement).findByText(
      "Story route: /acme/ws/docs?pane=settings",
      undefined,
      { timeout: 10_000 },
    )
    await expect(returned.requests).toEqual([
      { installationId: 42, connectionId: "con_docs", workspaceSlug: "docs" },
      "check",
    ])
  },
})
