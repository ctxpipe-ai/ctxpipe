import { eq } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import { beforeAll, expect, it, vi } from "vitest"

import { withOrgIdContext } from "../../auth/withAuth.js"
import { withOrgDbContext } from "../../db/client.js"
import { connections } from "../../db/schema/connections.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { storeOrganizationPlan } from "../../models/organization-plan.js"
import { replaceWorkspaceSourceRows } from "../../models/workspace-sources.js"
import { getWorkspaceById } from "../../models/workspaces.js"
import { createLogger, withLogger } from "../../observability/logger.js"
import { usePlainGitNetwork } from "../../services/git/plain-git-remote.js"
import { BILLING_TEST_ENV } from "../../test/billing-plan.js"
import {
  type NativeHydrationFixture,
  withNativeHydrationFixture,
} from "../../test/native-hydration-fixture.js"
import type { SourceChange } from "./edit.js"
import { FILE_ERROR_SOURCE_KEY } from "./projection-plan.js"
import {
  addWorkspaceSources,
  changeWorkspaceSource,
  findOpenAddPullRequest,
  listConnectionUsage,
  listWorkspaceSources,
  unlinkWorkspaceRepository,
} from "./service.js"

beforeAll(() => {
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL is required: run pnpm dev:infra")
})

/** An open pull request as GitHub lists it. */
function pull(number: number, branch: string) {
  return {
    number,
    html_url: `https://github.com/fixture/hydration-contract/pull/${number}`,
    head: { ref: branch, repo: { full_name: "fixture/hydration-contract" } },
    // ctxpipe opens each pull request as its GitHub App.
    user: { type: "Bot", login: "ctxpipe-fixture[bot]" },
    created_at: "2026-10-13T10:00:00Z",
  }
}

/**
 * GitHub's Git database API: every branch head is `parent`. Each write goes
 * into `writes`.
 */
function gitDatabase(
  parent: string,
  writes: Array<{ method: string; path: string; body: unknown }> = [],
) {
  return http.all(
    "https://api.github.com/repos/fixture/hydration-contract/git/*",
    async ({ request, params }) => {
      const path = String(params[0])
      if (request.method === "GET")
        return path.startsWith("ref/heads/")
          ? HttpResponse.json({ object: { sha: parent } })
          : HttpResponse.json({ tree: { sha: "b".repeat(40) } })
      writes.push({ method: request.method, path, body: await request.json() })
      return HttpResponse.json({ sha: "e".repeat(40) })
    },
  )
}

/** The format file of a Workspace at the newest format. */
const FORMAT_FILE = { ".ctxpipe/workspace.yaml": "format: 3\n" }

/**
 * GitHub's tree listing and file contents for the default branch: `files` is
 * every file of the Workspace repository, by path. The format file is at the
 * newest format unless `files` names it, or `format: null` removes it.
 */
function repositoryFiles(
  given: Record<string, string>,
  options: { format?: string | null } = {},
) {
  const files: Record<string, string> =
    options.format === null
      ? { ...given }
      : {
          ...FORMAT_FILE,
          ...(options.format === undefined
            ? {}
            : { ".ctxpipe/workspace.yaml": options.format }),
          ...given,
        }
  return [
    http.get(
      "https://api.github.com/repos/fixture/hydration-contract/git/trees/:sha",
      () =>
        HttpResponse.json({
          sha: "b".repeat(40),
          truncated: false,
          tree: Object.keys(files).map((path) => ({
            path,
            type: "blob",
            sha: "c".repeat(40),
          })),
        }),
    ),
    http.get(
      "https://api.github.com/repos/fixture/hydration-contract/contents/*",
      ({ params }) => {
        const content = files[String(params[0])]
        return content === undefined
          ? HttpResponse.json({ message: "Not found" }, { status: 404 })
          : HttpResponse.json({
              type: "file",
              encoding: "base64",
              content: Buffer.from(content).toString("base64"),
            })
      },
    ),
  ]
}

const linearFile = (connection: string, extra = "") =>
  `---\nprovider: linear\nconnection: ${connection}\nteams: [ENG]\n---\n${extra}`

/** An installed Linear connection in the fixture org. */
async function addLinearConnection(f: NativeHydrationFixture): Promise<string> {
  const id = `con_linear_${f.id}`
  await withOrgDbContext(f.org.id, (db) =>
    db.insert(connections).values({
      id,
      orgId: f.org.id,
      type: "linear",
      config: {
        status: "installed",
        workspaceId: "linear-org",
        workspaceName: "Example",
      },
    }),
  )
  return id
}

it(
  "opens a source change pull request from a new branch into the default branch",
  { timeout: 60_000 },
  async () => {
    const parent = "a".repeat(40)
    const gitWrites: Array<{ method: string; path: string; body: unknown }> = []
    const pullRequests: unknown[] = []
    await withNativeHydrationFixture(
      {
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        onGithubPullRequest: (body) => {
          pullRequests.push(body)
        },
      },
      async (f) => {
        f.server.use(
          // No source pull request is open.
          http.get(
            "https://api.github.com/repos/fixture/hydration-contract/pulls",
            () => HttpResponse.json([]),
          ),
          ...repositoryFiles({}),
          gitDatabase(parent, gitWrites),
        )
        const linear = await addLinearConnection(f)

        const result = await withOrgIdContext(f.org, async () => {
          const workspace = await getWorkspaceById(f.workspaceId)
          if (!workspace) throw new Error("Missing fixture Workspace")
          return changeWorkspaceSource({
            workspace,
            change: {
              action: "add",
              path: "sources/linear/eng.md",
              provider: "linear",
              connectionId: linear,
              scope: { teams: ["ENG"] },
            },
          })
        })

        expect(result).toMatchObject({
          outcome: "pull_request",
          path: "sources/linear/eng.md",
          pullRequestUrl:
            "https://github.com/fixture/hydration-contract/pull/41",
        })
        const head = expect.stringMatching(
          /^ctxpipe\/sources\/add\/linear\/eng\/[a-z0-9]+-[a-f0-9]{8}$/,
        )
        expect(pullRequests).toEqual([
          expect.objectContaining({ head, base: "main" }),
        ])
        expect(gitWrites).toContainEqual({
          method: "POST",
          path: "refs",
          body: {
            ref: expect.stringMatching(
              /^refs\/heads\/ctxpipe\/sources\/add\/linear\/eng\/[a-z0-9]+-[a-f0-9]{8}$/,
            ),
            sha: parent,
          },
        })
        expect(gitWrites.filter((write) => write.method === "PATCH")).toEqual([
          expect.objectContaining({
            path: expect.stringMatching(
              /^refs\/heads\/ctxpipe\/sources\/add\/linear\/eng\/[a-z0-9]+-[a-f0-9]{8}$/,
            ),
          }),
        ])
      },
    )
  },
)

it(
  "refuses each source writer when git has no format file or format 1, also when the cache is null or stale",
  { timeout: 60_000 },
  async () => {
    const gitWrites: Array<{ method: string; path: string; body: unknown }> = []
    await withNativeHydrationFixture(
      { github: true, githubWriteView: "writable", writeStatus: "writable" },
      async (f) => {
        f.server.use(
          http.get(
            "https://api.github.com/repos/fixture/hydration-contract/pulls",
            () => HttpResponse.json([]),
          ),
          gitDatabase("a".repeat(40), gitWrites),
        )
        const linear = await addLinearConnection(f)
        const add: SourceChange = {
          action: "add",
          path: "sources/linear/eng.md",
          provider: "linear",
          connectionId: linear,
          scope: { teams: ["ENG"] },
        }
        // Git decides, not the cache: a null cache (hydrate has not read the
        // file yet) and a stale cache of format 3 do not let a write through.
        const cases: Array<{ format: string | null; cache: number | null }> = [
          { format: null, cache: null },
          { format: "format: 1\n", cache: null },
          { format: "format: 1\n", cache: 3 },
          { format: null, cache: 0 },
        ]
        for (const { format, cache: formatVersion } of cases) {
          f.server.use(...repositoryFiles({}, { format }))
          await withOrgDbContext(f.org.id, (db) =>
            db
              .update(workspaces)
              .set({ formatVersion })
              .where(eq(workspaces.id, f.workspaceId)),
          )
          await withOrgIdContext(f.org, async () => {
            const workspace = await getWorkspaceById(f.workspaceId)
            if (!workspace) throw new Error("Missing fixture Workspace")
            const refused = expect.objectContaining({
              status: 409,
              message: expect.stringContaining("Upgrade this Workspace first"),
            })
            await expect(
              changeWorkspaceSource({ workspace, change: add }),
            ).rejects.toEqual(refused)
            await expect(
              addWorkspaceSources({ workspace, changes: [add] }),
            ).rejects.toEqual(refused)
            await expect(
              unlinkWorkspaceRepository({
                workspace,
                gitUrl: "https://github.com/acme/web",
              }),
            ).rejects.toEqual(refused)
          })
        }
        expect(gitWrites).toEqual([])
      },
    )
  },
)

it(
  "refuses an add that the plan has no room for, before it writes to GitHub",
  { timeout: 60_000 },
  async () => {
    const gitWrites: Array<{ method: string; path: string; body: unknown }> = []
    try {
      await withNativeHydrationFixture(
        { github: true, githubWriteView: "writable", writeStatus: "writable" },
        async (f) => {
          for (const [name, value] of Object.entries(BILLING_TEST_ENV))
            vi.stubEnv(name, value)
          f.server.use(
            http.get(
              "https://api.github.com/repos/fixture/hydration-contract/pulls",
              () => HttpResponse.json([]),
            ),
            ...repositoryFiles({}),
            gitDatabase("a".repeat(40), gitWrites),
          )
          const linear = await addLinearConnection(f)
          await storeOrganizationPlan(f.org.id, {
            ref: null,
            plan: { name: "Blue", sourceLimit: 0, state: "active" },
            asOf: new Date(),
          })
          const add = {
            action: "add",
            path: "sources/linear/eng.md",
            provider: "linear",
            connectionId: linear,
            scope: { teams: ["ENG"] },
          } as const
          await withOrgIdContext(f.org, async () => {
            const workspace = await getWorkspaceById(f.workspaceId)
            if (!workspace) throw new Error("Missing fixture Workspace")
            const refused = expect.objectContaining({
              status: 409,
              message: expect.stringContaining(
                "The plan Blue includes 0 sources for all Workspaces together",
              ),
            })
            await expect(
              changeWorkspaceSource({ workspace, change: add }),
            ).rejects.toEqual(refused)
            await expect(
              addWorkspaceSources({ workspace, changes: [add] }),
            ).rejects.toEqual(refused)
            expect(await listWorkspaceSources(workspace)).toMatchObject({
              plan: { name: "Blue", sourceLimit: 0, ingestionPaused: false },
            })
          })
        },
      )
    } finally {
      vi.unstubAllEnvs()
    }
    expect(gitWrites).toEqual([])
  },
)

it(
  "lists the open source pull requests of the connection's provider in Used in",
  { timeout: 60_000 },
  async () => {
    await withNativeHydrationFixture(
      { github: true, githubWriteView: "writable", writeStatus: "writable" },
      async (f) => {
        f.server.use(
          http.get(
            "https://api.github.com/repos/fixture/hydration-contract/pulls",
            () =>
              HttpResponse.json([
                pull(51, "ctxpipe/sources/add/notion/docs/k671414-0a1b2c3d"),
                pull(52, "ctxpipe/sources/add/linear/eng/k671415-0a1b2c3d"),
                pull(53, "feature/unrelated"),
              ]),
          ),
        )
        const linear = await addLinearConnection(f)

        const usage = await withOrgIdContext(f.org, () =>
          listConnectionUsage(linear),
        )

        // The Workspace has no Linear source yet: only the pull request.
        expect(usage).toEqual({
          items: [
            expect.objectContaining({
              workspaceId: f.workspaceId,
              workspaceSlug: "knowledge",
              sources: [],
              pendingChanges: [
                {
                  path: "sources/linear/eng.md",
                  provider: "linear",
                  action: "add",
                  pullRequestUrl:
                    "https://github.com/fixture/hydration-contract/pull/52",
                  createdAt: "2026-10-13T10:00:00Z",
                },
              ],
            }),
          ],
        })
      },
    )
  },
)

it(
  "distinguishes an unavailable GitHub list from a list with no open pull requests",
  { timeout: 60_000 },
  async () => {
    await withNativeHydrationFixture(
      { github: true, githubWriteView: "writable", writeStatus: "writable" },
      async (f) => {
        const pulls =
          "https://api.github.com/repos/fixture/hydration-contract/pulls"
        f.server.use(
          http.get(pulls, () => HttpResponse.json({}, { status: 403 })),
        )
        await withOrgIdContext(f.org, async () => {
          const workspace = await getWorkspaceById(f.workspaceId)
          if (!workspace) throw new Error("Missing fixture Workspace")
          await expect(
            withLogger(createLogger({}), () => listWorkspaceSources(workspace)),
          ).resolves.toMatchObject({
            pendingChanges: [],
            pendingChangesUnavailable: true,
          })
          f.server.use(http.get(pulls, () => HttpResponse.json([])))
          const list = await listWorkspaceSources(workspace)
          expect(list.pendingChanges).toEqual([])
          expect(list.pendingChangesUnavailable).toBeFalsy()
        })
      },
    )
  },
)

it(
  "hides a source pull request whose change no longer applies to the default branch",
  { timeout: 60_000 },
  async () => {
    await withNativeHydrationFixture(
      { github: true, githubWriteView: "writable", writeStatus: "writable" },
      async (f) => {
        f.server.use(
          http.get(
            "https://api.github.com/repos/fixture/hydration-contract/pulls",
            () =>
              HttpResponse.json([
                pull(61, "ctxpipe/sources/remove/linear/eng/k671414-0a1b2c3d"),
                pull(62, "ctxpipe/sources/remove/linear/gone/k671415-0a1b2c3d"),
                pull(63, "ctxpipe/sources/add/linear/eng/k671416-0a1b2c3d"),
                pull(64, "ctxpipe/sources/add/linear/ops/k671417-0a1b2c3d"),
              ]),
          ),
        )
        const linear = await addLinearConnection(f)
        // The default branch has the source "eng" and no source "gone".
        await replaceWorkspaceSourceRows({
          orgId: f.org.id,
          workspaceId: f.workspaceId,
          revision: f.sha,
          rows: [
            {
              sourceKey: "sources/linear/eng.md",
              provider: "linear",
              connectionId: linear,
              scope: { teams: ["ENG"] },
              status: "ok",
              statusDetail: null,
            },
          ],
        })

        const usage = await withOrgIdContext(f.org, () =>
          listConnectionUsage(linear),
        )

        const sources = await withOrgIdContext(f.org, async () => {
          const workspace = await getWorkspaceById(f.workspaceId)
          if (!workspace) throw new Error("Missing fixture Workspace")
          return listWorkspaceSources(workspace)
        })

        // "Used in" and the Sources settings show the same two.
        for (const pending of [
          usage?.items[0]?.pendingChanges,
          sources.pendingChanges,
        ])
          expect(
            pending?.map((change) => [change.action, change.path]),
          ).toEqual([
            ["remove", "sources/linear/eng.md"],
            ["add", "sources/linear/ops.md"],
          ])
      },
    )
  },
)

it(
  "gives a new source a path that no open source pull request uses",
  { timeout: 60_000 },
  async () => {
    const parent = "a".repeat(40)
    const pullRequests: Array<{ head?: string }> = []
    await withNativeHydrationFixture(
      {
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        onGithubPullRequest: (body) => {
          pullRequests.push(body as { head?: string })
        },
      },
      async (f) => {
        f.server.use(
          ...repositoryFiles({}),
          gitDatabase(parent),
          // A pull request that removes an earlier "linear" source is open.
          http.get(
            "https://api.github.com/repos/fixture/hydration-contract/pulls",
            () =>
              HttpResponse.json([
                pull(
                  34,
                  "ctxpipe/sources/remove/linear/linear/k17918-0a1b2c3d",
                ),
              ]),
          ),
        )
        const linear = await addLinearConnection(f)

        const result = await withOrgIdContext(f.org, async () => {
          const workspace = await getWorkspaceById(f.workspaceId)
          if (!workspace) throw new Error("Missing fixture Workspace")
          return changeWorkspaceSource({
            workspace,
            change: {
              action: "add",
              provider: "linear",
              connectionId: linear,
              scope: { teams: ["CTX"] },
            },
          })
        })

        expect(result).toMatchObject({ path: "sources/linear/linear-2.md" })
        expect(pullRequests[0]?.head).toMatch(
          /^ctxpipe\/sources\/add\/linear\/linear-2\//,
        )
      },
    )
  },
)

/** Add a Linear source in the fixture Workspace and return the result. */
async function addLinearSource(f: NativeHydrationFixture, linear: string) {
  return withOrgIdContext(f.org, async () => {
    const workspace = await getWorkspaceById(f.workspaceId)
    if (!workspace) throw new Error("Missing fixture Workspace")
    return changeWorkspaceSource({
      workspace,
      change: {
        action: "add",
        provider: "linear",
        connectionId: linear,
        scope: { teams: ["CTX"] },
      },
    })
  })
}

it(
  "skips the paths of existing files and of open and stale source pull requests for a new source",
  { timeout: 60_000 },
  async () => {
    await withNativeHydrationFixture(
      {
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        onGithubPullRequest: () => {},
      },
      async (f) => {
        f.server.use(
          ...repositoryFiles({
            "sources/linear/linear.md": linearFile("con_linear_existing"),
          }),
          gitDatabase("a".repeat(40)),
          http.get(
            "https://api.github.com/repos/fixture/hydration-contract/pulls",
            () =>
              HttpResponse.json([
                // Open: a source "linear" exists, so this removal applies.
                pull(
                  71,
                  "ctxpipe/sources/remove/linear/linear/k17918-0a1b2c3d",
                ),
                // Stale: no source "linear-2" exists, so it no longer applies.
                pull(
                  72,
                  "ctxpipe/sources/remove/linear/linear-2/k17919-0a1b2c3d",
                ),
              ]),
          ),
        )
        const linear = await addLinearConnection(f)
        await replaceWorkspaceSourceRows({
          orgId: f.org.id,
          workspaceId: f.workspaceId,
          revision: f.sha,
          rows: [
            {
              sourceKey: "sources/linear/linear.md",
              provider: "linear",
              connectionId: linear,
              scope: { teams: ["ENG"] },
              status: "ok",
              statusDetail: null,
            },
          ],
        })

        const result = await addLinearSource(f, linear)

        expect(result).toMatchObject({ path: "sources/linear/linear-3.md" })
      },
    )
  },
)

it(
  "still adds a source when GitHub cannot list the pull requests",
  { timeout: 60_000 },
  async () => {
    await withNativeHydrationFixture(
      {
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        onGithubPullRequest: () => {},
      },
      async (f) => {
        f.server.use(
          ...repositoryFiles({}),
          gitDatabase("a".repeat(40)),
          http.get(
            "https://api.github.com/repos/fixture/hydration-contract/pulls",
            () => HttpResponse.json({ message: "Not Found" }, { status: 404 }),
          ),
        )
        const linear = await addLinearConnection(f)

        // The failed listing logs a warning, so the call needs a logger.
        const result = await withLogger(createLogger({}), () =>
          addLinearSource(f, linear),
        )

        expect(result).toMatchObject({
          outcome: "pull_request",
          path: "sources/linear/linear.md",
        })
      },
    )
  },
)

it(
  "shows every source pull request while the legacy sources file cannot be read",
  { timeout: 60_000 },
  async () => {
    await withNativeHydrationFixture(
      { github: true, githubWriteView: "writable", writeStatus: "writable" },
      async (f) => {
        f.server.use(
          http.get(
            "https://api.github.com/repos/fixture/hydration-contract/pulls",
            () =>
              HttpResponse.json([
                // Each would be hidden if the file were readable.
                pull(81, "ctxpipe/sources/remove/linear/gone/k671414-0a1b2c3d"),
                pull(82, "ctxpipe/sources/add/linear/eng/k671415-0a1b2c3d"),
              ]),
          ),
        )
        const linear = await addLinearConnection(f)
        await replaceWorkspaceSourceRows({
          orgId: f.org.id,
          workspaceId: f.workspaceId,
          revision: f.sha,
          rows: [
            {
              sourceKey: "sources/linear/eng.md",
              provider: "linear",
              connectionId: linear,
              scope: { teams: ["ENG"] },
              status: "ok",
              statusDetail: null,
            },
            {
              sourceKey: FILE_ERROR_SOURCE_KEY,
              provider: null,
              connectionId: null,
              scope: {},
              status: "invalid",
              statusDetail: "The file is not valid YAML",
            },
          ],
        })

        const sources = await withOrgIdContext(f.org, async () => {
          const workspace = await getWorkspaceById(f.workspaceId)
          if (!workspace) throw new Error("Missing fixture Workspace")
          return listWorkspaceSources(workspace)
        })

        expect(sources.pendingChanges.map((c) => [c.action, c.path])).toEqual([
          ["remove", "sources/linear/gone.md"],
          ["add", "sources/linear/eng.md"],
        ])
      },
    )
  },
)

for (const change of ["edit", "remove"] as const)
  it(
    `opens a ${change} pull request from a ctxpipe/sources branch into the default branch`,
    { timeout: 60_000 },
    async () => {
      const pullRequests: unknown[] = []
      await withNativeHydrationFixture(
        {
          github: true,
          githubWriteView: "writable",
          writeStatus: "writable",
          onGithubPullRequest: (body) => {
            pullRequests.push(body)
          },
        },
        async (f) => {
          const linear = await addLinearConnection(f)
          f.server.use(
            http.get(
              "https://api.github.com/repos/fixture/hydration-contract/pulls",
              () => HttpResponse.json([]),
            ),
            ...repositoryFiles({
              "sources/linear/eng.md": linearFile(linear),
            }),
            gitDatabase("a".repeat(40)),
          )

          const result = await withOrgIdContext(f.org, async () => {
            const workspace = await getWorkspaceById(f.workspaceId)
            if (!workspace) throw new Error("Missing fixture Workspace")
            return changeWorkspaceSource({
              workspace,
              change:
                change === "edit"
                  ? {
                      action: "edit",
                      path: "sources/linear/eng.md",
                      provider: "linear",
                      connectionId: linear,
                      scope: { teams: ["OPS"] },
                    }
                  : { action: "remove", path: "sources/linear/eng.md" },
            })
          })

          expect(result).toMatchObject({ outcome: "pull_request" })
          expect(pullRequests).toEqual([
            expect.objectContaining({
              head: expect.stringMatching(
                new RegExp(
                  `^ctxpipe/sources/${change}/linear/eng/[a-z0-9]+-[a-f0-9]{8}$`,
                ),
              ),
              base: "main",
            }),
          ])
        },
      )
    },
  )

it(
  "offers remove only for a row whose source file a remove can name",
  { timeout: 60_000 },
  async () => {
    await withNativeHydrationFixture(
      { github: true, githubWriteView: "writable", writeStatus: "writable" },
      async (f) => {
        f.server.use(
          http.get(
            "https://api.github.com/repos/fixture/hydration-contract/pulls",
            () => HttpResponse.json([]),
          ),
        )
        const linear = await addLinearConnection(f)
        const invalid = {
          provider: null,
          connectionId: null,
          scope: {},
          status: "invalid" as const,
          statusDetail: "Not valid",
        }
        await replaceWorkspaceSourceRows({
          orgId: f.org.id,
          workspaceId: f.workspaceId,
          revision: f.sha,
          rows: [
            {
              sourceKey: "sources/linear/eng.md",
              provider: "linear",
              connectionId: linear,
              scope: { teams: ["ENG"] },
              status: "ok",
              statusDetail: null,
            },
            // An entry of the legacy file, and a repository file that the
            // upgrade cannot move: neither has a source file.
            { ...invalid, sourceKey: ".entry-2" },
            { ...invalid, sourceKey: "repositories/tools.md" },
          ],
        })

        const sources = await withOrgIdContext(f.org, async () => {
          const workspace = await getWorkspaceById(f.workspaceId)
          if (!workspace) throw new Error("Missing fixture Workspace")
          return listWorkspaceSources(workspace)
        })

        expect(
          sources.items.map((item) => [item.path, item.removable]).sort(),
        ).toEqual([
          [".entry-2", false],
          ["repositories/tools.md", false],
          ["sources/linear/eng.md", true],
        ])
      },
    )
  },
)

it(
  "renames a source file in a pull request as one move",
  { timeout: 60_000 },
  async () => {
    const gitWrites: Array<{ method: string; path: string; body: unknown }> = []
    const pullRequests: unknown[] = []
    await withNativeHydrationFixture(
      {
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        onGithubPullRequest: (body) => {
          pullRequests.push(body)
        },
      },
      async (f) => {
        const linear = await addLinearConnection(f)
        const source = linearFile(linear, "Keep this body.\n")
        f.server.use(
          http.get(
            "https://api.github.com/repos/fixture/hydration-contract/pulls",
            () => HttpResponse.json([]),
          ),
          ...repositoryFiles({
            "sources/linear/eng.md": source,
            "linear/ENG-1.md":
              "---\nsources:\n  - sources/linear/eng.md\n---\nIssue.\n",
          }),
          gitDatabase("a".repeat(40), gitWrites),
        )

        const result = await withOrgIdContext(f.org, async () => {
          const workspace = await getWorkspaceById(f.workspaceId)
          if (!workspace) throw new Error("Missing fixture Workspace")
          return changeWorkspaceSource({
            workspace,
            change: {
              action: "rename",
              path: "sources/linear/eng.md",
              newPath: "sources/linear/engineering.md",
            },
          })
        })

        expect(result).toMatchObject({
          outcome: "pull_request",
          path: "sources/linear/engineering.md",
        })
        // The branch names both paths.
        expect(pullRequests).toEqual([
          expect.objectContaining({
            head: expect.stringMatching(
              /^ctxpipe\/sources\/rename\/linear\/eng\/_to_\/linear\/engineering\/[a-z0-9]+-[a-f0-9]{8}$/,
            ),
          }),
        ])
        const entries = gitWrites
          .filter((write) => write.method === "POST" && write.path === "trees")
          .flatMap((write) => (write.body as { tree: unknown[] }).tree)
        // The unit keeps the old path: the hydrate of the merged revision
        // changes its `sources` list.
        expect(entries).toHaveLength(2)
        expect(entries).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: "sources/linear/engineering.md",
              content: source,
            }),
            expect.objectContaining({
              path: "sources/linear/eng.md",
              sha: null,
            }),
          ]),
        )
      },
    )
  },
)

for (const action of ["add", "edit", "rename", "remove"] as const)
  it(
    `opens a pull request for a source ${action} with only its own files`,
    { timeout: 60_000 },
    async () => {
      const gitWrites: Array<{ method: string; path: string; body: unknown }> =
        []
      await withNativeHydrationFixture(
        {
          github: true,
          githubWriteView: "writable",
          writeStatus: "writable",
          onGithubPullRequest: () => {},
        },
        async (f) => {
          const linear = await addLinearConnection(f)
          f.server.use(
            http.get(
              "https://api.github.com/repos/fixture/hydration-contract/pulls",
              () => HttpResponse.json([]),
            ),
            ...repositoryFiles({
              "sources/linear/eng.md": linearFile(linear, "Body.\n"),
              "ENG-1.md": "---\nsources:\n  - sources/linear/eng.md\n---\n",
            }),
            gitDatabase("a".repeat(40), gitWrites),
          )
          const change = {
            add: {
              action: "add" as const,
              path: "sources/linear/ops.md",
              provider: "linear" as const,
              connectionId: linear,
              scope: { teams: ["OPS"] },
            },
            edit: {
              action: "edit" as const,
              path: "sources/linear/eng.md",
              provider: "linear" as const,
              connectionId: linear,
              scope: { teams: ["ENG", "OPS"] },
            },
            rename: {
              action: "rename" as const,
              path: "sources/linear/eng.md",
              newPath: "sources/linear/engineering.md",
            },
            remove: {
              action: "remove" as const,
              path: "sources/linear/eng.md",
            },
          }[action]

          const result = await withLogger(createLogger({}), () =>
            withOrgIdContext(f.org, async () => {
              const workspace = await getWorkspaceById(f.workspaceId)
              if (!workspace) throw new Error("Missing fixture Workspace")
              return changeWorkspaceSource({ workspace, change })
            }),
          )

          const expected = {
            add: { files: ["sources/linear/ops.md"], deletes: [] },
            edit: { files: ["sources/linear/eng.md"], deletes: [] },
            rename: {
              files: ["sources/linear/engineering.md"],
              deletes: ["sources/linear/eng.md"],
            },
            remove: { files: [], deletes: ["sources/linear/eng.md"] },
          }[action]
          expect(result).toMatchObject({ outcome: "pull_request" })
          const entries = gitWrites
            .filter(
              (write) => write.method === "POST" && write.path === "trees",
            )
            .flatMap(
              (write) =>
                (
                  write.body as {
                    tree: Array<{ path: string; sha?: null; content?: string }>
                  }
                ).tree,
            )
          expect(
            entries.filter((entry) => entry.sha === null).map((e) => e.path),
          ).toEqual(expected.deletes)
          expect(
            entries.filter((entry) => entry.sha !== null).map((e) => e.path),
          ).toEqual(expected.files)
          if (action === "edit")
            expect(entries[0]?.content).toMatch(/---\nBody\.\n$/)
        },
      )
    },
  )

it(
  "refuses a rename to a taken path and a path that an open pull request names",
  { timeout: 60_000 },
  async () => {
    await withNativeHydrationFixture(
      { github: true, githubWriteView: "writable", writeStatus: "writable" },
      async (f) => {
        const linear = await addLinearConnection(f)
        f.server.use(
          http.get(
            "https://api.github.com/repos/fixture/hydration-contract/pulls",
            () =>
              HttpResponse.json([
                // An open rename: neither its old nor its new path is free.
                pull(
                  91,
                  "ctxpipe/sources/rename/linear/eng/_to_/linear/team/k91-0a1b2c3d",
                ),
              ]),
          ),
          ...repositoryFiles({
            "sources/linear/eng.md": linearFile(linear),
            "sources/linear/ops.md": linearFile(linear),
          }),
          gitDatabase("a".repeat(40)),
        )
        const run = (change: SourceChange) =>
          withOrgIdContext(f.org, async () => {
            const workspace = await getWorkspaceById(f.workspaceId)
            if (!workspace) throw new Error("Missing fixture Workspace")
            return changeWorkspaceSource({
              workspace,
              change,
            })
          })
        const rename = (path: string, newPath: string) =>
          run({ action: "rename", path, newPath })

        await expect(
          rename("sources/linear/eng.md", "sources/linear/ops.md"),
        ).rejects.toMatchObject({ status: 409 })
        await expect(
          rename("sources/linear/ops.md", "sources/linear/team.md"),
        ).rejects.toMatchObject({ status: 409 })
        await expect(
          rename("sources/linear/nope.md", "sources/linear/x.md"),
        ).rejects.toMatchObject({ status: 404 })
        await expect(
          run({
            action: "add",
            path: "sources/linear/team.md",
            provider: "linear",
            connectionId: linear,
            scope: { teams: ["CTX"] },
          }),
        ).rejects.toMatchObject({ status: 409 })
      },
    )
  },
)

it(
  "refuses an add of a repository that the projection links, and reads no file list",
  { timeout: 60_000 },
  async () => {
    const reads: string[] = []
    await withNativeHydrationFixture(
      { github: true, githubWriteView: "writable", writeStatus: "writable" },
      async (f) => {
        f.server.use(
          http.get(
            "https://api.github.com/repos/fixture/hydration-contract/pulls",
            () => HttpResponse.json([]),
          ),
          http.get(
            "https://api.github.com/repos/fixture/hydration-contract/git/trees/:sha",
            ({ request }) => {
              reads.push(request.url)
              return HttpResponse.json({ message: "Not used" }, { status: 500 })
            },
          ),
          http.get(
            "https://api.github.com/repos/fixture/hydration-contract/contents/*",
            ({ params }) => {
              reads.push(String(params[0]))
              return String(params[0]) === ".ctxpipe/workspace.yaml"
                ? HttpResponse.json({
                    type: "file",
                    encoding: "base64",
                    content: Buffer.from("format: 3\n").toString("base64"),
                  })
                : HttpResponse.json({ message: "Not found" }, { status: 404 })
            },
          ),
          gitDatabase("a".repeat(40)),
        )
        // A legacy YAML entry links the repository; the default branch has
        // no source file for it.
        await replaceWorkspaceSourceRows({
          orgId: f.org.id,
          workspaceId: f.workspaceId,
          revision: f.sha,
          rows: [
            {
              sourceKey: "linked-repositories",
              provider: "github",
              connectionId: f.connectionId,
              scope: { repositories: ["acme/web"] },
              status: "ok",
              statusDetail: null,
            },
          ],
        })

        await expect(
          withOrgIdContext(f.org, async () => {
            const workspace = await getWorkspaceById(f.workspaceId)
            if (!workspace) throw new Error("Missing fixture Workspace")
            return changeWorkspaceSource({
              workspace,
              change: {
                action: "add",
                provider: "github",
                connectionId: f.connectionId,
                scope: { repository: "Acme/Web" },
              },
            })
          }),
        ).rejects.toMatchObject({
          status: 409,
          message: expect.not.stringContaining("Upgrade this Workspace first"),
        })
        // Only the format file and the path of the new file are read.
        expect(reads).toEqual([
          ".ctxpipe/workspace.yaml",
          "sources/github/acme/web.md",
        ])
      },
    )
  },
)

it(
  "refuses an add of the Workspace repository with a 400 before it opens a pull request",
  { timeout: 60_000 },
  async () => {
    const writes: Array<{ method: string; path: string; body: unknown }> = []
    const opened: unknown[] = []
    await withNativeHydrationFixture(
      {
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        onGithubPullRequest: (body) => {
          opened.push(body)
        },
      },
      async (f) => {
        f.server.use(
          ...repositoryFiles({}),
          gitDatabase("a".repeat(40), writes),
          http.get(
            "https://api.github.com/repos/fixture/hydration-contract/pulls",
            () => HttpResponse.json([]),
          ),
        )
        const inWorkspace = <T>(
          run: (
            workspace: NonNullable<
              Awaited<ReturnType<typeof getWorkspaceById>>
            >,
          ) => Promise<T>,
        ) =>
          withOrgIdContext(f.org, async () => {
            const workspace = await getWorkspaceById(f.workspaceId)
            if (!workspace) throw new Error("Missing fixture Workspace")
            return run(workspace)
          })
        // GitHub names ignore the letter case, and the stored URL ends in .git.
        const own = {
          action: "add" as const,
          provider: "github" as const,
          connectionId: f.connectionId,
          scope: { repository: "Fixture/Hydration-Contract" },
        }
        const refused = {
          status: 400,
          message: expect.stringContaining(
            "A Workspace cannot link its own repository",
          ),
        }

        await expect(
          inWorkspace((workspace) =>
            changeWorkspaceSource({ workspace, change: own }),
          ),
        ).rejects.toMatchObject(refused)
        // One refused add refuses the whole batch.
        await expect(
          inWorkspace((workspace) =>
            addWorkspaceSources({
              workspace,
              changes: [{ ...own, scope: { repository: "acme/web" } }, own],
            }),
          ),
        ).rejects.toMatchObject(refused)
        expect(writes).toEqual([])
        expect(opened).toEqual([])
      },
    )
  },
)

it(
  "adds several GitHub repositories in one pull request and lists each as pending",
  { timeout: 60_000 },
  async () => {
    const gitWrites: Array<{ method: string; path: string; body: unknown }> = []
    const pullRequests: Array<{ head?: string }> = []
    await withNativeHydrationFixture(
      {
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        onGithubPullRequest: (body) => {
          pullRequests.push(body as { head?: string })
        },
      },
      async (f) => {
        f.server.use(
          ...repositoryFiles({}),
          gitDatabase("a".repeat(40), gitWrites),
          http.get(
            "https://api.github.com/repos/fixture/hydration-contract/pulls",
            () => HttpResponse.json([]),
          ),
        )
        const add = (repository: string) => ({
          action: "add" as const,
          provider: "github" as const,
          connectionId: f.connectionId,
          scope: { repository },
        })
        const run = (changes: ReturnType<typeof add>[]) =>
          withOrgIdContext(f.org, async () => {
            const workspace = await getWorkspaceById(f.workspaceId)
            if (!workspace) throw new Error("Missing fixture Workspace")
            return addWorkspaceSources({
              workspace,
              changes,
            })
          })

        const result = await run([add("acme/web"), add("acme/api")])

        expect(result).toMatchObject({
          outcome: "pull_request",
          paths: ["sources/github/acme/web.md", "sources/github/acme/api.md"],
        })
        expect(pullRequests).toHaveLength(1)
        expect(pullRequests[0]?.head).toMatch(
          /^ctxpipe\/sources\/add\/github\/acme\/web\/_and_\/github\/acme\/api\//,
        )
        const trees = gitWrites.filter((w) => w.path === "trees")
        expect(JSON.stringify(trees)).toContain("sources/github/acme/web.md")
        expect(JSON.stringify(trees)).toContain("sources/github/acme/api.md")

        // One refused add refuses the batch, and nothing more is opened.
        await expect(run([add("acme/web"), add("Acme/Web")])).rejects.toThrow(
          /already a source|exists/,
        )
        expect(pullRequests).toHaveLength(1)
      },
    )
  },
)

it(
  "lists each path of an open batch pull request as pending and refuses a later add of one",
  { timeout: 60_000 },
  async () => {
    await withNativeHydrationFixture(
      { github: true, githubWriteView: "writable", writeStatus: "writable" },
      async (f) => {
        f.server.use(
          ...repositoryFiles({}),
          gitDatabase("a".repeat(40)),
          http.get(
            "https://api.github.com/repos/fixture/hydration-contract/pulls",
            () =>
              HttpResponse.json([
                pull(
                  71,
                  "ctxpipe/sources/add/github/acme/web/_and_/github/acme/api/k71-0a1b2c3d",
                ),
              ]),
          ),
        )
        const inWorkspace = <T>(
          run: (
            workspace: NonNullable<
              Awaited<ReturnType<typeof getWorkspaceById>>
            >,
          ) => Promise<T>,
        ) =>
          withOrgIdContext(f.org, async () => {
            const workspace = await getWorkspaceById(f.workspaceId)
            if (!workspace) throw new Error("Missing fixture Workspace")
            return run(workspace)
          })

        const sources = await inWorkspace(listWorkspaceSources)

        expect(
          sources.pendingChanges.map((change) => [change.action, change.path]),
        ).toEqual([
          ["add", "sources/github/acme/web.md"],
          ["add", "sources/github/acme/api.md"],
        ])
        await expect(
          inWorkspace((workspace) =>
            changeWorkspaceSource({
              workspace,
              change: {
                action: "add",
                provider: "github",
                connectionId: f.connectionId,
                scope: { repository: "acme/api" },
              },
            }),
          ),
        ).rejects.toMatchObject({ status: 409 })
      },
    )
  },
)

it(
  "gives an auto path that no explicit path of the batch takes, and refuses a branch name over 200 characters",
  { timeout: 60_000 },
  async () => {
    const pullRequests: Array<{ head?: string }> = []
    await withNativeHydrationFixture(
      {
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        onGithubPullRequest: (body) => {
          pullRequests.push(body as { head?: string })
        },
      },
      async (f) => {
        f.server.use(
          ...repositoryFiles({}),
          gitDatabase("a".repeat(40)),
          http.get(
            "https://api.github.com/repos/fixture/hydration-contract/pulls",
            () => HttpResponse.json([]),
          ),
        )
        const linear = await addLinearConnection(f)
        const run = (
          changes: Parameters<typeof addWorkspaceSources>[0]["changes"],
        ) =>
          withOrgIdContext(f.org, async () => {
            const workspace = await getWorkspaceById(f.workspaceId)
            if (!workspace) throw new Error("Missing fixture Workspace")
            return addWorkspaceSources({ workspace, changes })
          })
        const team = (teams: string[], path?: string) => ({
          action: "add" as const,
          ...(path ? { path } : {}),
          provider: "linear" as const,
          connectionId: linear,
          scope: { teams },
        })

        const result = await run([
          team(["ENG"]),
          team(["OPS"], "sources/linear/linear.md"),
        ])

        expect(result.paths).toEqual([
          "sources/linear/linear-2.md",
          "sources/linear/linear.md",
        ])

        const repository = (index: number) => ({
          action: "add" as const,
          provider: "github" as const,
          connectionId: f.connectionId,
          scope: { repository: `acme/${"r".repeat(40)}-${index}` },
        })
        await expect(run([0, 1, 2, 3].map(repository))).rejects.toMatchObject({
          status: 400,
        })
        expect(pullRequests).toHaveLength(1)
      },
    )
  },
)

it(
  "finds the open pull request that adds one repository, and not another",
  { timeout: 60_000 },
  async () => {
    await withNativeHydrationFixture(
      { github: true, githubWriteView: "writable", writeStatus: "writable" },
      async (f) => {
        f.server.use(
          ...repositoryFiles({}),
          gitDatabase("a".repeat(40)),
          http.get(
            "https://api.github.com/repos/fixture/hydration-contract/pulls",
            () =>
              HttpResponse.json([
                pull(71, "ctxpipe/sources/add/github/acme/web/k71-0a1b2c3d"),
              ]),
          ),
        )
        const find = (repositoryName: string) =>
          withOrgIdContext(f.org, async () => {
            const workspace = await getWorkspaceById(f.workspaceId)
            if (!workspace) throw new Error("Missing fixture Workspace")
            return findOpenAddPullRequest({ workspace, repositoryName })
          })

        await expect(find("acme/web")).resolves.toContain("/pull/71")
        await expect(find("acme/api")).resolves.toBeUndefined()
      },
    )
  },
)

it(
  "adds a plain git source by URL, and refuses a URL that the policy refuses",
  { timeout: 60_000 },
  async () => {
    const gitWrites: Array<{ method: string; path: string; body: unknown }> = []
    const pullRequests: unknown[] = []
    // The hosted policy, and the test's own DNS answers: one public host,
    // one private host.
    vi.stubEnv("SANDBOX_PROVIDER", "nitro")
    const restore = usePlainGitNetwork({
      lookup: async (host) => [
        {
          address: host === "git.inside.example" ? "10.0.0.7" : "140.82.112.3",
        },
      ],
    })
    try {
      await withNativeHydrationFixture(
        {
          github: true,
          githubWriteView: "writable",
          writeStatus: "writable",
          onGithubPullRequest: (body) => {
            pullRequests.push(body)
          },
        },
        async (f) => {
          f.server.use(
            ...repositoryFiles({}),
            gitDatabase("a".repeat(40), gitWrites),
            http.get(
              "https://api.github.com/repos/fixture/hydration-contract/pulls",
              () => HttpResponse.json([]),
            ),
          )
          const add = (url: string, connectionId: string | null = null) =>
            withOrgIdContext(f.org, async () => {
              const workspace = await getWorkspaceById(f.workspaceId)
              if (!workspace) throw new Error("Missing fixture Workspace")
              return changeWorkspaceSource({
                workspace,
                change: {
                  action: "add",
                  provider: "git",
                  connectionId,
                  scope: { url },
                },
              })
            })

          await expect(
            add("https://git.example.org/team/app.git/"),
          ).resolves.toMatchObject({
            outcome: "pull_request",
            path: "sources/git/git.example.org/team-app.md",
          })
          expect(pullRequests).toHaveLength(1)
          // The file keeps the checked URL, and has no connection.
          const written = JSON.stringify(gitWrites)
          expect(written).toContain("sources/git/git.example.org/team-app.md")
          expect(written).toContain(
            "provider: git\\nurl: https://git.example.org/team/app.git\\n",
          )
          expect(written).not.toContain("connection:")

          // The hosted policy: https on port 443 to a public host only.
          for (const [url, reason] of [
            ["http://git.example.org/team/app.git", /must use an https:\/\//],
            ["git@github.com:fastify/fastify.git", /not a URL/],
            ["ssh://git@github.com/fastify/fastify.git", /https:\/\//],
            ["https://git.example.org:8443/team/app.git", /default HTTPS port/],
            ["https://git.inside.example/team/app.git", /no public address/],
          ] as const)
            await expect(add(url), url).rejects.toThrow(reason)
          await expect(
            add("https://git.example.org/team/other.git", f.connectionId),
          ).rejects.toThrow(/has no connection/)
          expect(pullRequests).toHaveLength(1)
        },
      )
    } finally {
      restore()
      vi.unstubAllEnvs()
    }
  },
)
