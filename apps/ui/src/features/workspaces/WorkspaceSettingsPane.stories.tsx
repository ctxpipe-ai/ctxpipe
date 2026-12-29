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

type Canvas = ReturnType<typeof within>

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

/** Opens a row of the settings. The state word is a part of the row name. */
async function openRow(canvas: Canvas, title: string) {
  const row = await canvas.findByRole("region", { name: title })
  const [trigger] = within(row).getAllByRole("button")
  if (!trigger) throw new Error(`The row ${title} has no button`)
  await userEvent.click(trigger)
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  return within(row)
}

/** The list of what the user must do, when it has loaded. */
const needsList = async (canvas: Canvas) =>
  within(await canvas.findByRole("region", { name: /needs? you$/ }))

/**
 * Settings pane of a Workspace, where an owner sees that nothing needs them.
 * Each part of the Workspace is a closed row with its state in a word, in this
 * order: Upgrades, Sources, Knowledge graph, Repository, Workspace, Danger zone.
 */
export const Settings = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() =>
      expect(canvas.getByText("Nothing needs you.")).toBeVisible(),
    )
    await expect(
      canvas.queryByRole("region", { name: /needs? you$/ }),
    ).toBeNull()
    const rows = ["Upgrades", "Sources", "Knowledge graph", "Repository"]
    const states = ["Up to date", "Connected", "Loaded", "Writable"]
    for (const [index, title] of rows.entries())
      await expect(
        await within(canvas.getByRole("region", { name: title })).findByText(
          states[index] ?? "",
        ),
      ).toBeVisible()
    await expect(
      canvas
        .getAllByRole("region")
        .map((region) => region.getAttribute("aria-labelledby")),
    ).toEqual(
      ["upgrades", "sources", "graph", "repository", "general", "danger"].map(
        (part) => `workspace-settings-${part}-title`,
      ),
    )
  },
})

/**
 * Settings pane of a Workspace with three providers. The owner opened the
 * Sources row and the Workspace row: each open row shows its details and its
 * settings under its title, and the other rows stay closed.
 */
export const Populated = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const general = await openRow(canvas, "Workspace")
    await expect(general.getByRole("textbox", { name: "Name" })).toHaveValue(
      docsWorkspaceDetail.displayName,
    )
    await expect(
      general.getByRole("textbox", { name: "URL name" }),
    ).toHaveValue(docsWorkspaceDetail.slug)
    const sources = await openRow(canvas, "Sources")
    await sources.findByText("acme/api")
    await expect(
      sources.getByRole("link", { name: "Add connection" }),
    ).toHaveAttribute("href", "/acme/connectors")
    await expect(canvas.queryByText("Delete Workspace")).toBeNull()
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
 * Settings pane of a Workspace that skipped 3 files. The list has one item that
 * names them, with one button that asks the agent to fix what it can. The owner
 * pressed Show details: the Knowledge graph row is open and lists each file.
 */
export const SkippedFiles = meta.story({
  args: {
    workspace: skippedFilesWorkspaceDetail,
    onFixWithAgent: fn(),
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement)
    const needs = await needsList(canvas)
    await expect(needs.getByText("1 thing needs you")).toBeVisible()
    await expect(needs.getByText("ctxpipe skipped 3 files")).toBeVisible()
    await userEvent.click(
      needs.getByRole("button", { name: "Fix using agent" }),
    )
    const prompt =
      "Hydrate skipped knowledge/billing/tax.md: Front matter is not valid. Fix the front matter of this file so that it is valid, then open the change."
    await expect(args.onFixWithAgent).toHaveBeenLastCalledWith(prompt)
    await userEvent.click(needs.getByRole("link", { name: /^Show details/ }))
    const row = canvas.getByRole("region", { name: "Knowledge graph" })
    await expect(row).toHaveFocus()
    await within(row).findByText("ctxpipe skipped 3 files")
    await within(row).findByText("Front matter is not valid")
    await within(row).findByText(
      "Repeats a linked repository or the Workspace's own repository",
    )
    expect(
      canvas.getByRole("link", { name: "knowledge/billing/tax.md" }),
    ).toBeVisible()
    // A legacy overlay file is not in Git: the row names the cause and has no fix.
    await within(row).findByText(
      "Knowledge from before Workspaces. ctxpipe shows it from its database, so it cannot be fixed here.",
    )
    // Its path is not in Git, so it is plain text: the Files pane would show "File not found".
    expect(within(row).getByText("knowledge/apis/imported.md")).toBeVisible()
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
    await expect(args.onFixWithAgent).toHaveBeenCalledTimes(2)
    await expect(args.onFixWithAgent).toHaveBeenLastCalledWith(prompt)
  },
})

/**
 * Settings pane of a Workspace, where an owner arrived with a link to the
 * upgrades ("Review upgrade" on a page that needs the upgrade first). The
 * Upgrades row is open, and the other rows stay closed.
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
    const canvas = within(canvasElement)
    await waitFor(() =>
      expect(canvas.getAllByRole("button", { expanded: true })).toHaveLength(1),
    )
    await waitFor(() =>
      expect(canvas.getByText("Format 3, the latest")).toBeVisible(),
    )
  },
})

/**
 * Settings pane of a Workspace that lost the access on GitHub. The list at the
 * top has the one thing to do: the cause, and the button that gives the access
 * on GitHub. The rows under it stay closed.
 */
export const ReadOnly = meta.story({
  args: {
    workspace: readOnlyWorkspaceDetail,
  },
  beforeEach: ({ msw }) => {
    msw.use(githubInstallationLinkedHandler)
  },
  play: async ({ canvasElement }) => {
    const needs = await needsList(within(canvasElement))
    await expect(needs.getByText("1 thing needs you")).toBeVisible()
    await expect(
      needs.getByRole("heading", { level: 3, name: /^Read-only: / }),
    ).toBeVisible()
    const give = needs.getByRole("button", { name: "Give access on GitHub" })
    await waitFor(() => expect(give).not.toHaveAttribute("data-pending"))
  },
})

/**
 * Settings pane of a Workspace whose format file is not valid. The list has the
 * cause and a button that opens the file on GitHub, at the root folder of the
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
  },
})

/**
 * Settings pane of a Workspace whose default branch is protected. This is a
 * normal state: nothing needs the owner, and the open Repository row says that
 * changes go by pull request.
 */
export const ProtectedDefaultBranch = meta.story({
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
    await waitFor(() =>
      expect(canvas.getByText("Nothing needs you.")).toBeVisible(),
    )
    const repository = await openRow(canvas, "Repository")
    await expect(
      repository.getByText(
        "The default branch is protected. A conversation pushes its own branch and opens a pull request.",
      ),
    ).toBeVisible()
    await expect(canvas.queryByRole("alert")).toBeNull()
    await expect(canvas.queryByText("Read-only")).toBeNull()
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
    const graph = await openRow(within(canvasElement), "Knowledge graph")
    await graph.findByText(/Answers still come from/)
    await expect(
      graph.getByText(/until the new repository finishes loading/),
    ).toBeVisible()
  },
})

/**
 * Settings pane of a Workspace that has no linked repositories yet. The owner
 * opened the Sources row, which offers the first repositories.
 */
export const EmptyLinkedRepos = meta.story({
  args: {
    workspace: emptyLinkedWorkspaceDetail,
  },
  play: async ({ canvasElement }) => {
    const sources = await openRow(within(canvasElement), "Sources")
    await sources.findByRole("button", { name: /add repositories/i })
  },
})

/**
 * Settings pane of a Workspace with a repository whose index has gaps, because
 * one of six projects could not be indexed. The index works, so nothing needs
 * the owner. The open Sources row has the cause as a detail.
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
    await waitFor(() =>
      expect(canvas.getByText("Nothing needs you.")).toBeVisible(),
    )
    const sources = await openRow(canvas, "Sources")
    // No source needs the owner, so the group starts closed.
    await userEvent.click(
      await sources.findByRole("button", { name: /^GitHub/ }),
    )
    await waitFor(() =>
      expect(sources.getByText("Indexed with issues")).toBeVisible(),
    )
    await expect(
      sources.getByText(/1 of 6 projects could not be indexed/),
    ).toBeVisible()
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
    await openRow(canvas, "Sources")
    const repository = await openRow(canvas, "Repository")
    await userEvent.click(
      repository.getByRole("button", {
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
 * Settings pane of a Workspace whose knowledge graph still loads. ctxpipe can
 * still find a file that it cannot read, so the pane names the work and does
 * not say that nothing needs the owner.
 */
export const Hydrating = meta.story({
  args: {
    workspace: hydratingWorkspaceDetail,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() =>
      expect(canvas.getByText("Loading the knowledge graph…")).toBeVisible(),
    )
    await expect(canvas.queryByText("Nothing needs you.")).toBeNull()
  },
})

/**
 * Settings pane of a Workspace whose knowledge graph did not load. The list has
 * the raw reason, what to do when it fails again, and Try again.
 */
export const HydrateFailed = meta.story({
  args: {
    workspace: failedHydrateWorkspaceDetail,
  },
  play: async ({ canvasElement }) => {
    const needs = await needsList(within(canvasElement))
    await expect(
      needs.getByText("The knowledge graph did not load"),
    ).toBeVisible()
    await expect(needs.getByRole("button", { name: "Try again" })).toBeVisible()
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
 * run. ctxpipe does the work, so nothing needs the owner, and each row at work
 * says so in its state.
 */
export const LiveWorkInSources = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() =>
      expect(canvas.getByText("Nothing needs you.")).toBeVisible(),
    )
    const graph = await openRow(canvas, "Knowledge graph")
    await waitFor(() =>
      expect(graph.getByText("Indexing the newest commit…")).toBeVisible(),
    )
    const sources = await openRow(canvas, "Sources")
    await waitFor(() => expect(sources.getByText("Working now")).toBeVisible())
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
 * Settings pane of a Workspace with a source that lost its access and a source
 * change that waits for its merge: two things, each with its own button. The
 * owner opened the details of the first one in the Sources row.
 */
export const SourceProblemsNeedYou = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const needs = await needsList(canvas)
    await expect(needs.getByText("2 things need you")).toBeVisible()
    await expect(
      needs.getByRole("link", { name: "Open Connectors" }),
    ).toHaveAttribute("href", "/acme/connectors")
    await expect(
      needs.getByRole("link", { name: "Open pull request" }),
    ).toHaveAttribute("href", "https://github.com/acme/docs/pull/31")
    await userEvent.click(
      needs.getByRole("link", {
        name: "Show details: ctxpipe lost access to Linear (Acme Linear)",
      }),
    )
    const sources = within(canvas.getByRole("region", { name: "Sources" }))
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

/** The plan pauses ingestion, and it has no place for the Linear source. */
const planStopsIngestion = [
  workspaceSourcesHandler({
    ...appAndLinearSources("ok"),
    plan: { name: "Blue", sourceLimit: 1, ingestionPaused: true },
    items: appAndLinearSources("ok").items.map((item) =>
      item.provider === "linear"
        ? {
            ...item,
            status: "over_limit" as const,
            statusDetail:
              "The plan of the organization has no room for this source. ctxpipe does not sync it now, and it keeps what it read before.",
          }
        : item,
    ),
  }),
  workspaceUpgradesHandler(
    upgradesFixture(
      [
        upgradeItemFixture({
          key: "reingest",
          kind: "reingest",
          title: "Fresh re-ingestion of the source repositories",
          fromFormat: 3,
        }),
      ],
      { formatVersion: 3 },
    ),
  ),
]

/**
 * Settings pane of a Workspace whose plan pauses ingestion and has no place for
 * one source. The re-ingestion cannot start in a pause, so it waits under the
 * pause and has no button of its own. An owner opens Billing.
 */
export const PlanStopsIngestion = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const needs = await needsList(canvas)
    await expect(needs.getByText("2 things need you")).toBeVisible()
    await expect(
      needs.getByText("Waiting for this: the re-ingestion."),
    ).toBeVisible()
    await waitFor(() =>
      expect(needs.getAllByRole("link", { name: "Open Billing" })).toHaveLength(
        2,
      ),
    )
    for (const link of needs.getAllByRole("link", { name: "Open Billing" }))
      await expect(link).toHaveAttribute("href", "/acme/api/v1/billing")
    // The list has the two problems, so the open row does not repeat them.
    const sources = await openRow(canvas, "Sources")
    await waitFor(() =>
      expect(sources.getByText("Over the limit")).toBeVisible(),
    )
    await expect(sources.getByText("Paused")).toBeVisible()
    await expect(sources.queryByText("Ingestion is paused")).toBeNull()
  },
  beforeEach: ({ msw }) => {
    msw.use(...planStopsIngestion)
  },
})

/**
 * Settings pane of a Workspace whose plan stops ingestion, for a member. Only
 * an owner or admin can open Billing, so each item says to ask an admin.
 */
export const PlanStopsIngestionMember = meta.story({
  parameters: {
    visual: { skip: "Behavior test: PlanStopsIngestion has the shot." },
  },
  play: async ({ canvasElement }) => {
    const needs = await needsList(within(canvasElement))
    await waitFor(() =>
      expect(needs.getAllByText("Ask an admin")).toHaveLength(2),
    )
    await expect(needs.queryByRole("link", { name: "Open Billing" })).toBeNull()
  },
  beforeEach: ({ msw }) => {
    msw.use(activeMemberRoleHandler("member"), ...planStopsIngestion)
  },
})

/** GitHub sources that the App of one connection cannot read. */
const lostRepository = (repository: string, connectionId: string) =>
  workspaceSourceFixture({
    path: `sources/github/${repository}.md`,
    provider: "github",
    connectionId,
    connectionName: "acme",
    scope: { repository },
    scopeSummary: repository,
    status: "out_of_access",
    statusDetail: `ctxpipe has no access to these repositories: ${repository}. Add them to the GitHub App installation of this connection.`,
  })

/**
 * Settings pane of a Workspace that lost the access on GitHub, which stops five
 * parts: the files, the graph, two source repositories, the format upgrade and
 * the re-ingestion. The list has one item, because one step fixes all of them.
 */
export const OneCauseStopsManyParts = meta.story({
  args: {
    workspace: {
      ...readOnlyWorkspaceDetail,
      writeAccessFix: "github_access",
      hydrateStatus: "failed",
      hydrateError: "ctxpipe has no access to this repository.",
    },
  },
  play: async ({ canvasElement }) => {
    const needs = await needsList(within(canvasElement))
    await expect(needs.getByText("1 thing needs you")).toBeVisible()
    await expect(
      needs.getByText(
        "Select these source repositories too: acme/app and acme/web.",
      ),
    ).toBeVisible()
    await expect(
      needs.getByText(
        "Waiting for this: the knowledge graph, the format upgrade, and the re-ingestion.",
      ),
    ).toBeVisible()
    await expect(needs.getAllByRole("button")).toHaveLength(1)
    await waitFor(() =>
      expect(needs.getByRole("button")).not.toHaveAttribute("data-pending"),
    )
  },
  beforeEach: ({ args, msw }) => {
    const connectionId = args.workspace.githubConnectionId ?? "con_gh"
    msw.use(
      workspaceSourcesHandler(
        workspaceSourceList({
          items: [
            lostRepository("acme/app", connectionId),
            lostRepository("acme/web", connectionId),
          ],
        }),
      ),
      workspaceUpgradesHandler(
        upgradesFixture([
          upgradeItemFixture({
            status: "blocked",
            blockedReason: "write_access",
          }),
          upgradeItemFixture({
            key: "reingest-3",
            kind: "reingest",
            title: "Fresh re-ingestion of the source repositories",
            status: "blocked",
            blockedReason: "write_access",
          }),
        ]),
      ),
    )
  },
})

/**
 * Settings pane of a Workspace with five causes that have nothing to do with
 * each other. The first item unblocks the most and has the white button. Each
 * other item has one quiet button, and a long file list is cut to three. The
 * agent gets the source files, and the list names the file to change by hand.
 */
export const SeveralThingsNeedYou = meta.story({
  args: { onFixWithAgent: fn() },
  play: async ({ args, canvasElement }) => {
    const needs = await needsList(within(canvasElement))
    await expect(needs.getByText("5 things need you")).toBeVisible()
    await expect(
      needs
        .getAllByRole("heading", { level: 3 })
        .map((heading) => heading.textContent),
    ).toEqual([
      "ctxpipe cannot read partner/app",
      "The re-ingestion failed",
      "Linear is not connected",
      "5 source files are not valid",
      "Merge 2 source changes",
    ])
    await expect(needs.getByText("And 2 more.")).toBeVisible()
    await expect(
      needs.getByText(
        (_, element) =>
          element?.tagName === "P" &&
          element.textContent ===
            "The agent cannot fix repositories/tools.md. Change this file in Git.",
      ),
    ).toBeVisible()
    await userEvent.click(
      needs.getByRole("button", { name: "Fix using agent" }),
    )
    await expect(args.onFixWithAgent).toHaveBeenCalledWith(
      expect.stringMatching(
        /\["sources\/slack\/engineering\.md",.*"sources\/slack\/support\.md"\]$/,
      ),
    )
    await waitFor(() =>
      expect(
        needs.getByRole("button", { name: "Give access on GitHub" }),
      ).not.toHaveAttribute("data-pending"),
    )
  },
  beforeEach: ({ msw }) => {
    msw.use(
      workspaceUpgradesHandler(
        upgradesFixture(
          [
            upgradeItemFixture({
              key: "reingest-3",
              kind: "reingest",
              title: "Fresh re-ingestion of the source repositories",
              status: "failed",
              failure: {
                code: "timeout",
                step: "ingest",
                repository: "acme/app",
                summary: "The run took longer than 6 hours",
              },
            }),
          ],
          { formatVersion: 3 },
        ),
      ),
      workspaceSourcesHandler(
        workspaceSourceList({
          items: [
            lostRepository("partner/app", "con_partner"),
            workspaceSourceFixture({
              path: "sources/linear/eng.md",
              provider: "linear",
              connectionName: null,
              status: "connection_missing",
              statusDetail: "The connection was removed",
            }),
            ...["engineering", "incidents", "releases", "support"].map((name) =>
              workspaceSourceFixture({
                path: `sources/slack/${name}.md`,
                provider: "slack",
                status: "invalid",
                statusDetail: "Unknown key: channel",
              }),
            ),
            workspaceSourceFixture({
              path: "repositories/tools.md",
              provider: null,
              connectionId: null,
              connectionName: null,
              status: "invalid",
              statusDetail:
                "ctxpipe links only GitHub repositories. Move the link into .ctxpipe/sources.yaml or remove the file.",
              removable: false,
            }),
          ],
          pendingChanges: [31, 32].map((number) => ({
            path: `sources/linear/team-${number}.md`,
            provider: "linear" as const,
            action: "add" as const,
            pullRequestUrl: `https://github.com/acme/docs/pull/${number}`,
            createdAt: "2026-10-27T09:10:00.000Z",
          })),
        }),
      ),
    )
  },
})

/**
 * Settings pane of a Workspace that has an upgrade to start, for a member. Only
 * an owner or admin can start it, so the item has "Ask an admin" in place of a
 * button. The text says what the upgrade does.
 */
export const MemberCannotStart = meta.story({
  play: async ({ canvasElement }) => {
    const needs = await needsList(within(canvasElement))
    await waitFor(() => expect(needs.getByText("Ask an admin")).toBeVisible())
    await expect(needs.queryByRole("button")).toBeNull()
  },
  beforeEach: ({ msw }) => {
    msw.use(
      activeMemberRoleHandler("member"),
      workspaceUpgradesHandler(upgradesFixture([upgradeItemFixture()])),
    )
  },
})

/**
 * Settings pane of a Workspace whose upgrade pull request is open. The list
 * asks the owner to merge it, with the link to GitHub as the one button.
 */
export const UpgradeToMerge = meta.story({
  play: async ({ canvasElement }) => {
    const needs = await needsList(within(canvasElement))
    await expect(
      needs.getByRole("link", { name: "Open pull request" }),
    ).toHaveAttribute("href", "https://github.com/acme/docs/pull/7")
  },
  beforeEach: ({ msw }) => {
    msw.use(
      workspaceUpgradesHandler(
        upgradesFixture([
          upgradeItemFixture({
            status: "pr_open",
            pullRequest: {
              url: "https://github.com/acme/docs/pull/7",
              number: 7,
            },
          }),
        ]),
      ),
    )
  },
})

/**
 * Settings pane of a Workspace that has its write access again, while the
 * upgrade still has the old block. The list offers Check again, so the owner is
 * not stuck behind a cause that is gone. The open Upgrades row says the same.
 */
export const AccessIsBack = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const needs = await needsList(canvas)
    await waitFor(() =>
      expect(needs.getByRole("button", { name: /^Check again/ })).toBeVisible(),
    )
    await userEvent.click(needs.getByRole("link", { name: /^Show details/ }))
    const row = within(canvas.getByRole("region", { name: "Upgrades" }))
    for (const part of [needs, row]) {
      await waitFor(() =>
        expect(part.getByText("The upgrade can continue")).toBeVisible(),
      )
      await expect(
        part.getByText(
          "ctxpipe has write access now. Press Check again to continue.",
        ),
      ).toBeVisible()
    }
    await expect(canvas.queryByText(/Connect the Workspace/)).toBeNull()
  },
  beforeEach: ({ msw }) => {
    msw.use(
      workspaceUpgradesHandler(
        upgradesFixture([
          upgradeItemFixture({
            status: "blocked",
            blockedReason: "write_access",
          }),
        ]),
      ),
    )
  },
})

/**
 * Settings pane of a Workspace whose repository has a newer format than this
 * ctxpipe version reads, for example after a rollback. The button opens the
 * guide that the operator needs to install a newer version.
 */
export const NeedsNewerVersion = meta.story({
  args: {
    workspace: {
      ...readOnlyWorkspaceDetail,
      writeAccessFix: "upgrade_ctxpipe",
      readOnlyReason:
        "This Workspace needs a newer ctxpipe version. ctxpipe can read it, but it cannot write to it until you upgrade ctxpipe.",
    },
  },
  play: async ({ canvasElement }) => {
    const needs = await needsList(within(canvasElement))
    await expect(
      needs.getByRole("link", { name: "Open the upgrade guide" }),
    ).toHaveAttribute(
      "href",
      "https://docs.ctxpipe.ai/docs/self-hosting/upgrades",
    )
  },
  beforeEach: ({ msw }) => {
    msw.use(workspaceUpgradesHandler(upgradesFixture([], { formatVersion: 9 })))
  },
})

/**
 * Settings pane of a Workspace that got a newer format, while the re-ingestion
 * still waits for the check of that format. The check can find that the owner
 * must act, so the pane names it and does not say that nothing needs them.
 */
export const CheckingFormat = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() =>
      expect(canvas.getByText("Checking the format…")).toBeVisible(),
    )
    await expect(canvas.queryByText("Nothing needs you.")).toBeNull()
  },
  beforeEach: ({ msw }) => {
    msw.use(
      workspaceUpgradesHandler(
        upgradesFixture(
          [
            upgradeItemFixture({
              key: "reingest-3",
              kind: "reingest",
              title: "Fresh re-ingestion of the source repositories",
              status: "blocked",
              blockedReason: "needs_format",
              targetFormat: 3,
            }),
          ],
          { formatVersion: 3 },
        ),
      ),
    )
  },
})

/**
 * Settings pane of a Workspace while ctxpipe checks the write access, for
 * example after Check again. The check can still find a problem, so the pane
 * names the check and does not say that nothing needs the owner.
 */
export const CheckingWriteAccess = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await waitFor(() =>
      expect(canvas.getByText("Checking write access…")).toBeVisible(),
    )
    await expect(canvas.queryByText("Nothing needs you.")).toBeNull()
    await expect(
      canvas.queryByRole("region", { name: /needs? you$/ }),
    ).toBeNull()
  },
  args: {
    workspace: {
      ...docsWorkspaceDetail,
      writeStatus: "unknown",
      readOnlyReason: null,
      writeAccessFix: null,
    },
  },
})

/**
 * Settings pane of a Workspace while its reads run. A skeleton holds the line
 * under the title, and the pane does not say yet that nothing needs the owner.
 */
export const NeedsLoading = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await canvas.findByRole("region", { name: "Upgrades" })
    await expect(canvas.queryByText("Nothing needs you.")).toBeNull()
  },
  beforeEach: ({ msw }) => {
    msw.use(workspaceUpgradesHandler("loading"))
  },
})

/**
 * Settings pane of a Workspace whose upgrades did not load. The list says that
 * it can miss something and offers Try again, so the owner does not read an
 * empty list as good news.
 */
export const UpgradesReadFailed = meta.story({
  play: async ({ canvasElement }) => {
    const needs = await needsList(within(canvasElement))
    await expect(needs.getByText("Could not load the upgrades")).toBeVisible()
    await expect(needs.getByRole("button", { name: "Try again" })).toBeVisible()
  },
  beforeEach: ({ msw }) => {
    msw.use(workspaceUpgradesHandler("error"))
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
 * Settings pane of a Workspace, with a long Upgrades history. The list stays
 * short with five rows. The member clicked "Show all" to show all 12 rows, and
 * opened the newest row, which gives what it showed when the upgrade ran.
 */
export const LongUpgradeHistory = meta.story({
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await openRow(canvas, "Upgrades")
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
    await openRow(canvas, "Repository")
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
    await openRow(canvas, "Repository")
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
    await openRow(canvas, "Workspace")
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
    await openRow(canvas, "Danger zone")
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
    await openRow(canvas, "Danger zone")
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
    await openRow(canvas, "Danger zone")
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
