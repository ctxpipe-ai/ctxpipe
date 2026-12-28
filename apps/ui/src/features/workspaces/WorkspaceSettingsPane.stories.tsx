import { delay, HttpResponse, http } from "msw"
import { Toaster } from "sonner"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import {
  githubInstallationLinkedHandler,
  githubInstallationNoneHandler,
  signedInHandlers,
} from "@/mocks/handlers"
import { setupGuideHandlers } from "@/mocks/setup-guide-handlers"
import {
  githubInstallationReposHandler,
  orgActivityHandler,
  workspaceActivityHandler,
  workspaceDetailHandler,
  workspaceListHandler,
} from "@/mocks/workspace-handlers"
import {
  ingestionItemFixture,
  workspaceIngestionHandlers,
} from "@/mocks/workspace-ingestion-handlers"
import {
  activeMemberRoleHandler,
  orgConnectionsHandler,
  workspaceSourceFixture,
  workspaceSourceList,
  workspaceSourcesHandler,
} from "@/mocks/workspace-sources-handlers"
import {
  upgradeItemFixture,
  upgradesFixture,
  workspaceUpgradeAutomaticHandlers,
  workspaceUpgradesHandler,
  pendingWorkspaceUpgradesHandler,
} from "@/mocks/workspace-upgrades-handlers"
import { OrgHomePageContent } from "@/routes/$orgSlug.index"

import type { StoryRouteParams } from "../../../.storybook/decorators/with-story-route"
import preview from "../../../.storybook/preview"
import {
  docsWorkspace,
  docsWorkspaceDetail,
  emptyLinkedWorkspaceDetail,
  failedHydrateWorkspaceDetail,
  hydratingWorkspaceDetail,
  projectionLagWorkspaceDetail,
  readOnlyWorkspaceDetail,
  rootFolderWorkspaceDetail,
  skippedFilesWorkspaceDetail,
} from "./workspace-fixtures"
import { WorkspaceSettingsPane } from "./WorkspaceSettingsPane"

/**
 * Scrolls the pane to an element for the screenshot. The cards above the
 * element and the fonts set where it is, so this waits until the cards have
 * loaded and the fonts are ready.
 */
async function centerAfterLoad(
  canvasElement: HTMLElement,
  element: HTMLElement,
) {
  await within(canvasElement).findByRole("button", {
    name: /add repositories/i,
  })
  await waitFor(() =>
    expect(canvasElement.querySelector("[aria-busy=true]")).toBeNull(),
  )
  await canvasElement.ownerDocument.fonts.ready
  element.scrollIntoView({ block: "center" })
}

const meta = preview.meta({
  title: "Components/Workspaces/SettingsPane",
  component: WorkspaceSettingsPane,
  decorators: [
    (Story) => (
      <div className="h-[40rem] overflow-auto bg-zinc-950">
        <Story />
      </div>
    ),
  ],
  beforeEach: ({ msw }) => {
    msw.use(
      ...signedInHandlers,
      activeMemberRoleHandler("admin"),
      ...workspaceIngestionHandlers({}),
      pendingWorkspaceUpgradesHandler({}),
      workspaceListHandler([docsWorkspace]),
      githubInstallationReposHandler(),
      workspaceSourcesHandler(workspaceSourceList()),
      orgConnectionsHandler([{ id: "con_gh", type: "github" }]),
      workspaceUpgradesHandler(upgradesFixture([], { formatVersion: 3 })),
      // Upgrades wait for a start by hand.
      ...workspaceUpgradeAutomaticHandlers(),
      // The org has the GitHub App installed.
      githubInstallationLinkedHandler,
    )
  },
  parameters: {
    app: "root",
    review: { kind: "component" },
    layout: "fullscreen",
    storyRoute: {
      pattern: "orgIndex",
      orgSlug: "acme",
    } satisfies StoryRouteParams,
  },
  args: {
    orgSlug: "acme",
    workspace: docsWorkspaceDetail,
    onOpenFile: fn(),
  },
})

/**
 * Settings pane of a Workspace, where an owner manages its upgrades, sources,
 * graph and repository: everything is up to date, and one GitHub repository is
 * a source.
 */
export const Settings = meta.story()

/**
 * Settings pane of a Workspace, where an owner manages its repository, sources,
 * and upgrades. Every card is filled, in this order: Upgrades, Sources,
 * Knowledge graph, Repository, Workspace, and Danger zone. Each card gives its
 * state in its body, and the Sources card has three providers.
 */
export const Populated = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByText("acme/api")
    const cards = canvas
      .getAllByRole("heading", { level: 2 })
      .map((heading) => heading.textContent)
    await expect(cards).toEqual([
      "Upgrades",
      "Sources",
      "Knowledge graph",
      "Repository",
      "Workspace",
      "Danger zone",
    ])
    await expect(
      canvas.getByText("ctxpipe can push to this repository."),
    ).toBeVisible()
    await expect(
      canvas.getByText("The knowledge graph is loaded."),
    ).toBeVisible()
    await expect(canvas.getByText("Everything is up to date.")).toBeVisible()
    await expect(canvas.getByRole("textbox", { name: "Name" })).toHaveValue(
      docsWorkspaceDetail.displayName,
    )
    await expect(
      canvas.getByText("Shown in the sidebar and to your team."),
    ).toBeVisible()
    await expect(canvas.getByRole("textbox", { name: "URL name" })).toHaveValue(
      docsWorkspaceDetail.slug,
    )
    await expect(
      canvas.getByRole("region", { name: "Repository" }),
    ).toBeVisible()
    await expect(
      canvas.getByRole("region", { name: "Sources" }),
    ).toBeInTheDocument()
    await expect(
      canvas.getByRole("link", { name: "Add connection" }),
    ).toHaveAttribute("href", "/acme/connectors")
    await expect(
      canvas.getByRole("heading", { level: 3, name: "Delete this Workspace" }),
    ).toBeVisible()
  },
  beforeEach: ({ msw }) => {
    msw.use(
      workspaceSourcesHandler(
        workspaceSourceList({
          items: [
            workspaceSourceFixture({
              path: "product-repos",
              provider: "github",
              connectionId: "con_gh1",
              connectionName: "acme-gh",
              scope: { repositories: ["acme/api", "acme/web"] },
              scopeSummary: "2 repositories",
            }),
            workspaceSourceFixture({
              path: "eng-docs",
              provider: "confluence",
              connectionId: "con_cf1",
              connectionName: "acme.atlassian.net",
              scopeSummary: "3 spaces",
            }),
            workspaceSourceFixture({
              path: "eng-issues",
              provider: "linear",
              connectionId: "con_li1",
              connectionName: "Acme Linear",
              scope: { teams: ["ENG"] },
              scopeSummary: "1 team",
            }),
          ],
        }),
      ),
      orgConnectionsHandler([
        { id: "con_gh1", type: "github", displayName: "acme-gh" },
        { id: "con_cf1", type: "forge" },
        { id: "con_li1", type: "linear" },
      ]),
    )
  },
})

/**
 * Settings pane of a Workspace, where an owner checks the knowledge graph. The
 * load skipped 3 files, so the Knowledge graph card and the summary have a
 * mark, and the card lists each file with its cause. A legacy overlay file has
 * no fix button, because no edit of the Workspace repository changes it.
 */
export const SkippedFiles = meta.story({
  args: {
    workspace: skippedFilesWorkspaceDetail,
    onFixWithAgent: fn(),
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByText("ctxpipe skipped 3 files")
    // The summary names the card that needs the user.
    await waitFor(() =>
      expect(
        canvas.getByRole("link", { name: "Knowledge graph" }),
      ).toBeVisible(),
    )
    await canvas.findByText("Front matter is not valid")
    await canvas.findByText(
      "Repeats a linked repository or the Workspace's own repository",
    )
    expect(
      canvas.getByRole("link", { name: "knowledge/billing/tax.md" }),
    ).toBeVisible()
    // A legacy overlay file is not in Git: the row names the cause and has no fix.
    await canvas.findByText(
      "Knowledge from before Workspaces. ctxpipe shows it from its database, so it cannot be fixed here.",
    )
    // Its path is not in Git, so it is plain text: the Files pane would show "File not found".
    expect(canvas.getByText("knowledge/apis/imported.md")).toBeVisible()
    expect(
      canvas.queryByRole("link", { name: "knowledge/apis/imported.md" }),
    ).toBeNull()
    expect(
      canvas.queryByRole("button", {
        name: "Fix knowledge/apis/imported.md using agent",
      }),
    ).toBeNull()
    // Only the front matter file of Git offers the agent.
    expect(
      canvas.queryByRole("button", {
        name: "Fix repositories/app-copy.md using agent",
      }),
    ).toBeNull()
    await userEvent.click(
      canvas.getByRole("button", {
        name: "Fix knowledge/billing/tax.md using agent",
      }),
    )
    await expect(args.onFixWithAgent).toHaveBeenCalledWith(
      "Hydrate skipped knowledge/billing/tax.md: Front matter is not valid. Fix the front matter of this file so that it is valid, then open the change.",
    )
  },
})

/**
 * Settings pane of a Workspace, where an owner manages its repository, sources,
 * and upgrades. A link with the upgrades hash landed on the Upgrades card and
 * put the focus on it.
 */
export const LandsOnUpgrades = meta.story({
  parameters: {
    storyRoute: {
      pattern: "orgIndex",
      orgSlug: "acme",
      search: "#upgrades",
    } satisfies StoryRouteParams,
  },
  play: async ({ canvasElement }) => {
    await waitFor(() =>
      expect(
        within(canvasElement).getByRole("region", { name: "Upgrades" }),
      ).toHaveFocus(),
    )
  },
})

/**
 * Settings pane of a Workspace, where an owner manages its repository, sources,
 * and upgrades: the Workspace repository is read-only. The line has the cause
 * and the button that gives the access on GitHub.
 */
export const ReadOnly = meta.story({
  args: {
    workspace: readOnlyWorkspaceDetail,
  },
  beforeEach: ({ msw }) => {
    msw.use(githubInstallationLinkedHandler)
  },
  play: async ({ canvasElement }) => {
    const give = await within(canvasElement).findByRole("button", {
      name: "Give access on GitHub",
    })
    await waitFor(() => expect(give).not.toHaveAttribute("data-pending"))
    // The Repository card is below the fold of the pane.
    await centerAfterLoad(canvasElement, give)
  },
})

/**
 * Settings pane of a Workspace whose format file is not valid. The line has the
 * cause and a link that opens the file on GitHub, at the root folder of the
 * Workspace.
 */
export const InvalidFormatFile = meta.story({
  args: {
    workspace: {
      ...rootFolderWorkspaceDetail,
      writeStatus: "read_only",
      readOnlyReason:
        "The file .ctxpipe/workspace.yaml is not valid. ctxpipe can read this Workspace, but it cannot write to it until the file is repaired.",
      writeAccessFix: "format_file",
    },
  },
  play: async ({ canvasElement, args }) => {
    const link = await within(canvasElement).findByRole("link", {
      name: "Open the file on GitHub",
    })
    await expect(link).toHaveAttribute(
      "href",
      expect.stringMatching(
        new RegExp(
          `/blob/main/${args.workspace.rootPath}/\\.ctxpipe/workspace\\.yaml$`,
        ),
      ),
    )
    await centerAfterLoad(canvasElement, link)
  },
})

/**
 * Settings pane of a Workspace. The default branch is protected, so a neutral
 * note says that changes go by pull request. No warning and no "fix it" show.
 */
export const ProtectedDefaultBranch = meta.story({
  parameters: {
    visual: {
      skip: "Behavior test: it ends in the same state as EmptyLinkedRepos.",
    },
  },
  args: {
    workspace: {
      ...readOnlyWorkspaceDetail,
      conversationWritable: true,
      writeAccessFix: null,
      readOnlyReason:
        "The default branch is protected. Jobs cannot push it; conversation chat can still push a session branch and open a pull request.",
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByText("Changes by pull request")
    await canvas.findByText(
      "The default branch is protected. A conversation pushes its own branch and opens a pull request.",
    )
    await waitFor(() => expect(canvas.queryByRole("alert")).toBeNull())
    await waitFor(() => expect(canvas.queryByText(/fix it/)).toBeNull())
    await waitFor(() => expect(canvas.queryByText("Read-only")).toBeNull())
  },
})

/**
 * Settings pane of a Paste Workspace that no GitHub connection reads. The owner
 * clicked "Select the repository again", and the context repository dialog is
 * open, where Select GitHub binds the repository.
 */
export const ReadOnlyWithoutConnection = meta.story({
  args: {
    workspace: {
      ...readOnlyWorkspaceDetail,
      githubConnectionId: null,
      writeAccessFix: "select_repository",
      readOnlyReason:
        "GitHub is not connected for this organization. An owner or admin must install the GitHub App and add this repository to the installation.",
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(
      await canvas.findByRole("button", {
        name: "Select the repository again",
      }),
    )
    const body = within(canvasElement.ownerDocument.body)
    const dialog = await body.findByRole("dialog")
    await waitFor(() =>
      expect(
        within(dialog).getByRole("heading", { name: "Context repository" }),
      ).toBeVisible(),
    )
  },
  beforeEach: ({ msw }) => {
    // The handler of no installation also matches the repository list, so
    // the list handler comes first.
    msw.use(githubInstallationReposHandler(), githubInstallationNoneHandler)
  },
})

/**
 * Settings pane of a Workspace: a new repository still loads, so a note says
 * answers still come from the old one.
 */
export const ProjectionLag = meta.story({
  args: {
    workspace: projectionLagWorkspaceDetail,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByText(/Answers still come from/)
    await expect(
      canvas.getByText(/until the new repository finishes loading/),
    ).toBeVisible()
  },
})

/**
 * Settings pane of a Workspace, where an owner manages its repository, sources,
 * and upgrades: the Workspace has no linked repositories.
 */
export const EmptyLinkedRepos = meta.story({
  args: {
    workspace: emptyLinkedWorkspaceDetail,
  },
})

/**
 * Settings pane of a Workspace: a linked repository was indexed with issues,
 * because one of six projects could not be indexed.
 */
export const LinkedRepositoryWithIssues = meta.story({
  args: {
    workspace: {
      ...docsWorkspaceDetail,
      linkedRepositories: docsWorkspaceDetail.linkedRepositories.map(
        (repository, index) =>
          index === 0
            ? {
                ...repository,
                indexedSha: repository.desiredSha ?? repository.indexedSha,
                indexingStatus: "complete_with_issues",
                indexingError:
                  "TypeScript code intelligence is incomplete: 1 of 6 projects could not be indexed (packages/broken)",
              }
            : repository,
      ),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByText("Indexed with issues")
    await canvas.findByText(/1 of 6 projects could not be indexed/)
  },
})

/**
 * Settings pane of a Workspace. The owner opened the context repository picker
 * and then the Add repositories dialog, which lists the repositories. The two
 * dialogs share one cached repository query.
 */
export const AddRepositories = meta.story({
  args: {
    workspace: emptyLinkedWorkspaceDetail,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const body = within(canvasElement.ownerDocument.body)
    await userEvent.click(
      await canvas.findByRole("button", {
        name: "Change the context repository",
      }),
    )
    const picker = await body.findByRole("dialog")
    await within(picker).findByText("acme/handbook")
    await userEvent.keyboard("{Escape}")
    await waitFor(() => expect(body.queryByRole("dialog")).toBeNull())

    // The focus of the click scrolls the pane to the button. The browser
    // centers a button that is out of view, but only reveals the edge of a
    // button that shows by one pixel, so the page behind the dialog would
    // depend on single pixels. Center the button first. A cap trim takes its
    // height from the font, so wait for the fonts before the scroll.
    const add = await canvas.findByRole("button", { name: /add repositories/i })
    await canvasElement.ownerDocument.fonts.ready
    add.scrollIntoView({ block: "center" })
    await userEvent.click(add)
    const dialog = await body.findByRole("dialog", {
      name: /add repositories/i,
    })
    await expect(
      await within(dialog).findByText("acme/handbook"),
    ).toBeInTheDocument()
  },
  beforeEach: ({ msw }) => {
    // Only an owner or admin sees the repository pickers. The Add
    // repositories dialog reads the Workspace and its format (2 or higher).
    msw.use(
      activeMemberRoleHandler("owner"),
      workspaceUpgradesHandler(upgradesFixture([], { formatVersion: 3 })),
      workspaceDetailHandler(emptyLinkedWorkspaceDetail),
    )
  },
})

/**
 * Settings pane of a Workspace, where an owner manages its repository, sources,
 * and upgrades: the knowledge graph still loads.
 */
export const Hydrating = meta.story({
  args: {
    workspace: hydratingWorkspaceDetail,
  },
})

/**
 * Settings pane of a Workspace, where an owner checks the knowledge graph. The
 * graph did not load, so the Knowledge graph card gives the next step and the
 * raw reason, and the summary links to the card.
 */
export const HydrateFailed = meta.story({
  args: {
    workspace: failedHydrateWorkspaceDetail,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByText("The knowledge graph did not load")
    // The summary names the card that needs the user.
    await waitFor(() =>
      expect(
        canvas.getByRole("link", { name: "Knowledge graph" }),
      ).toBeVisible(),
    )
  },
})

/**
 * Settings pane of a Workspace, where an owner checks the knowledge graph. The
 * load of a new commit failed while the older graph still answers. No Prepare
 * failed page shows, so the card has its own Try again.
 */
export const HydrateFailedWithReadyGraph = meta.story({
  args: {
    workspace: {
      ...failedHydrateWorkspaceDetail,
      activeProjectionSha: "4f2a9c1d7e3b",
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByText("The knowledge graph did not load")
    const retry = canvas.getByRole("button", { name: "Try again" })
    await expect(retry).toBeVisible()
    // The card sits below the fold of the pane: show it in the screenshot.
    await centerAfterLoad(canvasElement, retry)
  },
})

/** A GitHub source of acme/app and a Linear source. */
const appAndLinearSources = (linearStatus: "ok" | "out_of_access") =>
  workspaceSourceList({
    items: [
      workspaceSourceFixture({
        path: "sources/github/acme/app.md",
        provider: "github",
        connectionId: "con_gh",
        connectionName: "acme",
        scope: { repository: "acme/app" },
        scopeSummary: "acme/app",
      }),
      workspaceSourceFixture({
        path: "sources/linear/eng.md",
        provider: "linear",
        connectionId: "con_li",
        connectionName: "Acme Linear",
        scope: { teams: ["ENG"] },
        scopeSummary: "1 team",
        ...(linearStatus === "out_of_access"
          ? {
              status: "out_of_access" as const,
              statusDetail:
                "The Linear connection cannot read the team ENG. Give it access in Linear, or remove the team.",
            }
          : {}),
      }),
    ],
    ...(linearStatus === "out_of_access"
      ? {
          pendingChanges: [
            {
              path: "sources/linear/support.md",
              provider: "linear" as const,
              action: "add" as const,
              pullRequestUrl: "https://github.com/acme/docs/pull/31",
              createdAt: "2026-10-27T09:10:00.000Z",
            },
          ],
        }
      : {}),
  })

/** Three runs of acme/app (one for each push), a Linear sync, and a hydrate. */
const busyIngestion = workspaceIngestionHandlers({
  docs: [
    ingestionItemFixture({
      id: "run_publish",
      name: "acme/app",
      stage: "publishing",
      progress: null,
      minutesAgo: 80,
    }),
    ingestionItemFixture({ id: "run_read", name: "acme/app", minutesAgo: 30 }),
    ingestionItemFixture({
      id: "run_wait",
      name: "acme/app",
      stage: "waiting",
      progress: null,
      minutesAgo: 5,
    }),
    ingestionItemFixture({
      id: "run_linear",
      kind: "source_sync",
      name: "Linear",
      stage: null,
      progress: null,
      minutesAgo: 20,
    }),
    ingestionItemFixture({
      id: "run_hydrate",
      kind: "hydrate",
      name: null,
      stage: null,
      progress: null,
      minutesAgo: 3,
    }),
  ],
})

/**
 * Stops the clock at the time that `busyIngestion` counts from. Each run shows
 * its seconds, so with a clock that runs, the screenshot shows the time that
 * the play took. Returns the function that starts the clock again.
 */
const busyIngestionNow = Date.now()
function stopClockOfBusyIngestion() {
  const realDateNow = Date.now
  Date.now = () => busyIngestionNow
  return () => {
    Date.now = realDateNow
  }
}

/**
 * Settings pane of a Workspace. Each source shows its live work in its own row:
 * the word of the run that is the furthest, and its time. The "3 runs" list of
 * one source is open, with the stage, the count, and the wait reason of each
 * run. The Knowledge graph card shows the hydrate, and the summary names the
 * parts at work. A press on a part of the summary moves the focus to its card.
 */
export const LiveWorkInSources = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const sources = within(
      await canvas.findByRole("region", { name: "Sources" }),
    )
    await sources.findByText("Publishing")
    await sources.findByText("Syncing")
    await userEvent.click(
      sources.getByRole("button", { name: "Show the 3 runs of acme/app" }),
    )
    await expect(sources.getByText("3 of 8 parts done")).toBeVisible()
    await expect(
      sources.getByText(
        "Two runs of one repository do not publish at the same time. This run starts when the earlier run ends.",
      ),
    ).toBeVisible()
    await expect(
      sources.getByText("You can leave this page. The work continues."),
    ).toBeVisible()
    await expect(canvas.getByText("Indexing the newest commit…")).toBeVisible()
    await expect(canvas.getByText(/Nothing needs you\. Running:/)).toBeVisible()
    await userEvent.click(canvas.getByRole("link", { name: "Knowledge graph" }))
    await expect(
      canvas.getByRole("region", { name: "Knowledge graph" }),
    ).toHaveFocus()
  },
  beforeEach: ({ msw }) => {
    msw.use(
      ...busyIngestion,
      workspaceSourcesHandler(appAndLinearSources("ok")),
      orgConnectionsHandler([
        { id: "con_gh", type: "github", displayName: "acme" },
        { id: "con_li", type: "linear", displayName: "Acme Linear" },
      ]),
    )
    return stopClockOfBusyIngestion()
  },
})

/**
 * Settings pane of a Workspace. A source has a problem while its sync runs, and
 * the problem still shows. The summary counts the sources that need the owner:
 * the source with the problem and the source that waits for its merge.
 */
export const SourceProblemsNeedYou = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const sources = within(
      await canvas.findByRole("region", { name: "Sources" }),
    )
    await sources.findByText("Out of access")
    // The live work loads after the org read: it shows under the problem.
    await waitFor(() => expect(sources.getByText("Syncing now")).toBeVisible())
    await expect(sources.queryByText("Syncing")).toBeNull()
    await expect(sources.getByText("Awaiting merge")).toBeVisible()
    await expect(
      sources.getByRole("link", {
        name: "Open the pull request. It opens on GitHub in a new tab.",
      }),
    ).toHaveAttribute("href", "https://github.com/acme/docs/pull/31")
    await waitFor(() =>
      expect(canvas.getByText(/1 part needs you:/)).toBeVisible(),
    )
    await expect(canvas.getByRole("link", { name: "Sources" })).toBeVisible()
  },
  beforeEach: ({ msw }) => {
    msw.use(
      ...busyIngestion,
      workspaceSourcesHandler(appAndLinearSources("out_of_access")),
      orgConnectionsHandler([
        { id: "con_gh", type: "github", displayName: "acme" },
        { id: "con_li", type: "linear", displayName: "Acme Linear" },
      ]),
    )
    return stopClockOfBusyIngestion()
  },
})

/** Twelve applied upgrades, one each 3 days back from Oct 21. */
const longHistory = Array.from({ length: 12 }, (_, index) =>
  upgradeItemFixture({
    key: `reingest-${index}`,
    kind: "reingest",
    title: `Re-ingestion ${12 - index}`,
    status: "completed",
    fromFormat: 3,
    targetFormat: 3,
    steps: [],
    updatedAt: new Date(
      Date.UTC(2026, 9, 21, 6) - index * 3 * 86_400_000,
    ).toISOString(),
  }),
)

/**
 * Settings pane of a Workspace, with a long Upgrades history. The card stays
 * short with five rows. The member clicked "Show all" to show all 12 rows, and
 * opened the newest row, which gives what it showed when the upgrade ran.
 */
export const LongUpgradeHistory = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(
      await canvas.findByRole("button", {
        name: "History · 12 applied, last on Oct 21",
      }),
    )
    const applied = canvas.getByRole("list", { name: "Applied upgrades" })
    await waitFor(() =>
      expect(within(applied).getAllByRole("listitem")).toHaveLength(5),
    )
    await userEvent.click(canvas.getByRole("button", { name: "Show all 12" }))
    await waitFor(() =>
      expect(within(applied).getAllByRole("listitem")).toHaveLength(12),
    )
    const newest = within(
      within(applied).getByRole("listitem", { name: "Re-ingestion 12" }),
    )
    // A closed row keeps its detail hidden.
    await expect(newest.getByText(/This uses model calls/)).not.toBeVisible()
    await userEvent.click(newest.getByRole("button"))
    await waitFor(() =>
      expect(newest.getByText(/This uses model calls/)).toBeVisible(),
    )
  },
  beforeEach: ({ msw }) => {
    msw.use(
      workspaceUpgradesHandler(
        upgradesFixture(longHistory, { formatVersion: 3 }),
      ),
    )
  },
})

const rootFolderPatches: unknown[] = []

/**
 * Settings pane of a Workspace that lives in docs/context of a larger
 * repository. The root folder field explains the setting and saves on its own.
 * The owner saved a new root folder after the field refused a path outside the
 * repository.
 */
export const RootFolder = meta.story({
  args: {
    workspace: rootFolderWorkspaceDetail,
  },
  decorators: [
    (Story) => (
      <>
        <Story />
        <Toaster />
      </>
    ),
  ],
  play: async ({ canvasElement }) => {
    rootFolderPatches.length = 0
    const canvas = within(canvasElement)
    const field = await canvas.findByRole("textbox", { name: /root folder/i })
    await expect(field).toHaveValue("docs/context")
    await expect(
      canvas.getByText(/reads and changes files only in this folder/i),
    ).toBeVisible()
    const save = canvas.getByRole("button", { name: /save root folder/i })
    await expect(save).toBeDisabled()

    await userEvent.clear(field)
    await userEvent.type(field, "../secrets")
    await waitFor(() =>
      expect(canvas.getByText(/use a relative folder path/i)).toBeVisible(),
    )
    await waitFor(() =>
      expect(
        canvas.getByRole("button", { name: /save root folder/i }),
      ).toBeDisabled(),
    )

    await userEvent.clear(field)
    await userEvent.type(field, "handbook/context/")
    await waitFor(() =>
      expect(
        canvas.getByRole("button", { name: /save root folder/i }),
      ).toBeEnabled(),
    )
    await userEvent.click(save)
    await waitFor(() =>
      expect(rootFolderPatches).toEqual([{ rootPath: "handbook/context" }]),
    )
    // End with the pointer off the button, so its color is the idle one.
    await userEvent.unhover(save)
  },
  beforeEach: ({ msw }) => {
    msw.use(
      workspaceListHandler([docsWorkspace]),
      githubInstallationReposHandler(),
      http.patch(
        ({ request }) =>
          /\/api\/v1\/workspaces\/[^/]+$/.test(new URL(request.url).pathname),
        async ({ request }) => {
          const body = (await request.json()) as { rootPath?: string }
          rootFolderPatches.push(body)
          return HttpResponse.json({
            ...rootFolderWorkspaceDetail,
            rootPath: body.rootPath ?? rootFolderWorkspaceDetail.rootPath,
          })
        },
      ),
    )
  },
})

/**
 * Settings pane of a Workspace: the context repository dialog could not save a
 * pasted git URL, so an error shows.
 */
export const RelinkError = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(
      await canvas.findByRole("button", {
        name: "Change the context repository",
      }),
    )
    const body = within(canvasElement.ownerDocument.body)
    const dialog = await body.findByRole("dialog")
    const scoped = within(dialog)
    await userEvent.click(scoped.getByRole("tab", { name: /paste url/i }))
    await userEvent.type(
      scoped.getByLabelText(/git url/i),
      "https://github.com/acme/taken.git",
    )
    const save = scoped.getByRole("button", { name: /^save$/i })
    await userEvent.click(save)
    await waitFor(() => scoped.getByText(/could not save/i))
    // End with the pointer off the button, so its color is the idle one.
    await userEvent.unhover(save)
  },
  beforeEach: ({ msw }) => {
    msw.use(
      workspaceListHandler([docsWorkspace]),
      githubInstallationReposHandler(),
      http.patch(
        ({ request }) =>
          /\/api\/v1\/workspaces\/[^/]+$/.test(new URL(request.url).pathname),
        () =>
          HttpResponse.json(
            { error: "That git URL is already used by another Workspace." },
            { status: 409 },
          ),
      ),
    )
  },
})

/**
 * Settings pane of a Workspace. The server refused a rename that it cannot
 * write to AGENTS.md (WS-5), so a message gives the reason, and the URL name
 * (slug) stays the same.
 */
export const RenameRefused = meta.story({
  decorators: [
    (Story) => (
      <>
        <Story />
        <Toaster />
      </>
    ),
  ],
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const name = canvas.getByRole("textbox", { name: /^name$/i })
    await userEvent.clear(name)
    await userEvent.type(name, "Renamed Workspace")
    const save = canvas.getByRole("button", { name: /^save$/i })
    await userEvent.click(save)
    const body = within(canvasElement.ownerDocument.body)
    await body.findByText(/rename could not be scheduled/i)
    await expect(
      canvas.getByRole("textbox", { name: /^url name$/i }),
    ).toHaveValue(docsWorkspaceDetail.slug)
    // End with the pointer off the button, so its color is the idle one.
    await userEvent.unhover(save)
  },
  beforeEach: ({ msw }) => {
    msw.use(
      workspaceListHandler([docsWorkspace]),
      githubInstallationReposHandler(),
      http.patch(
        ({ request }) =>
          /\/api\/v1\/workspaces\/[^/]+$/.test(new URL(request.url).pathname),
        () =>
          HttpResponse.json(
            {
              error:
                "The display name is stored in the Workspace repository, and the rename could not be scheduled there. Connect the repository through GitHub, then try again.",
            },
            { status: 409 },
          ),
      ),
    )
  },
})

/**
 * Settings pane of a Workspace: the owner typed the Workspace name in the
 * delete dialog and confirmed, so the dialog closed and the delete starts.
 */
export const DeleteConfirmOpen = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      workspaceListHandler([docsWorkspace]),
      githubInstallationReposHandler(),
      http.delete(
        ({ request }) =>
          /\/api\/v1\/workspaces\/[^/]+$/.test(new URL(request.url).pathname),
        () => new HttpResponse(null, { status: 204 }),
      ),
    )
  },
  parameters: {
    visual: {
      skip: "Behavior test: it ends after the delete, when the product leaves this page for Home; DeleteConfirmPending shows the confirmed dialog.",
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(
      canvas.getByRole("button", { name: "Delete Workspace" }),
    )
    const body = within(canvasElement.ownerDocument.body)
    const dialog = await body.findByRole("alertdialog")
    const scoped = within(dialog)
    expect(scoped.getByPlaceholderText("Docs")).toBeInTheDocument()
    await userEvent.type(scoped.getByLabelText("Workspace name"), "Wrong")
    await waitFor(() =>
      expect(
        scoped.getByRole("button", { name: "Delete Workspace" }),
      ).toBeDisabled(),
    )
    await userEvent.clear(scoped.getByLabelText("Workspace name"))
    await userEvent.type(scoped.getByLabelText("Workspace name"), "Docs")
    await waitFor(() =>
      expect(
        scoped.getByRole("button", { name: "Delete Workspace" }),
      ).toBeEnabled(),
    )
    await userEvent.keyboard("{Enter}")
    await waitFor(() => {
      expect(body.queryByRole("alertdialog")).not.toBeInTheDocument()
    })
  },
})

/**
 * Settings pane of a Workspace: the owner confirmed the delete dialog, and the
 * delete request still runs, so the button shows a spinner.
 */
export const DeleteConfirmPending = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await userEvent.click(
      canvas.getByRole("button", { name: "Delete Workspace" }),
    )
    const body = within(canvasElement.ownerDocument.body)
    const dialog = await body.findByRole("alertdialog")
    const scoped = within(dialog)
    await userEvent.type(scoped.getByLabelText("Workspace name"), "Docs")
    await userEvent.keyboard("{Enter}")
    await waitFor(() => {
      const pending = scoped.getByRole("button", { name: "Delete Workspace" })
      expect(
        pending.querySelector("svg[role='presentation']"),
      ).toBeInTheDocument()
    })
  },
  beforeEach: ({ msw }) => {
    msw.use(
      workspaceListHandler([docsWorkspace]),
      githubInstallationReposHandler(),
      http.delete(
        ({ request }) =>
          /\/api\/v1\/workspaces\/[^/]+$/.test(new URL(request.url).pathname),
        async () => {
          await delay("infinite")
          return new HttpResponse(null, { status: 204 })
        },
      ),
    )
  },
})

/**
 * Settings pane of a Workspace above the org home body. The owner, who
 * dismissed the setup guide, deleted the only Workspace. Home reads the same
 * list cache and shows zero Workspaces at once, also when the list request does
 * not complete.
 */
export const DeleteLastWorkspaceEmptiesHome = meta.story({
  beforeEach: ({ msw }) => {
    let deleted = false
    msw.use(
      http.get(
        ({ request }) =>
          /\/api\/v1\/workspaces$/.test(new URL(request.url).pathname),
        async () => {
          if (deleted) await delay("infinite")
          return HttpResponse.json({
            items: [docsWorkspace],
            lastUsedWorkspaceId: docsWorkspace.id,
          })
        },
      ),
      workspaceActivityHandler(),
      // With no Workspace left, Home shows the activity of the organization.
      orgActivityHandler(),
      githubInstallationReposHandler(),
      // Home reads the landing Workspace and the setup guide signals.
      workspaceDetailHandler(docsWorkspaceDetail),
      ...setupGuideHandlers({
        github: githubInstallationLinkedHandler,
        connectors: orgConnectionsHandler([{ id: "con_gh", type: "github" }]),
      }),
      http.delete(
        ({ request }) =>
          /\/api\/v1\/workspaces\/[^/]+$/.test(new URL(request.url).pathname),
        () => {
          deleted = true
          return new HttpResponse(null, { status: 204 })
        },
      ),
    )
    // The owner dismissed the setup guide, so Home with no Workspace shows
    // Create Workspace and not the guide.
    window.localStorage.setItem(
      "ctxpipe:userPreferences",
      JSON.stringify({
        orgGuides: {
          "user_storybook:acme": { dismissedAt: "2026-01-01T00:00:00.000Z" },
        },
      }),
    )
  },
  render: (args) => (
    <>
      <WorkspaceSettingsPane {...args} />
      <OrgHomePageContent orgSlug="acme" />
    </>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    // Query again on each try: Home swaps the disabled composer for a new one when the list loads.
    await waitFor(() =>
      expect(
        canvas.getByPlaceholderText(
          "What should ctxpipe do in this Workspace?",
        ),
      ).toBeEnabled(),
    )
    await userEvent.click(
      canvas.getByRole("button", { name: "Delete Workspace" }),
    )
    const body = within(canvasElement.ownerDocument.body)
    const dialog = await body.findByRole("alertdialog")
    await userEvent.type(
      within(dialog).getByLabelText("Workspace name"),
      "Docs",
    )
    await userEvent.keyboard("{Enter}")
    await waitFor(() => {
      expect(body.queryByRole("alertdialog")).not.toBeInTheDocument()
    })
    await waitFor(() => {
      expect(
        canvas.getByPlaceholderText(
          "What should ctxpipe do in this Workspace?",
        ),
      ).toBeDisabled()
    })
    expect(
      canvas.getByRole("button", { name: "Create Workspace" }),
    ).toBeVisible()
    // The empty activity of the organization is the last part of Home to load.
    await waitFor(() =>
      expect(
        canvas.getByText("No commits on the default branch yet."),
      ).toBeVisible(),
    )
    // The composer takes the focus when the list loads, and the pane scrolls
    // to it. Where it scrolls depends on which parts of the page have loaded
    // at that time. Scroll to the empty Home, so that the end is the same on
    // each host. A cap trim takes its height from the font, so wait for the
    // fonts before the scroll.
    await canvasElement.ownerDocument.fonts.ready
    canvas
      .getByRole("button", { name: "Create Workspace" })
      .scrollIntoView({ block: "center" })
  },
})
