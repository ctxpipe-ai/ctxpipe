import { eq } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { cleanupSeededOrg, type SeededOrg, seedOrg } from "../../../test/db.js"
import { useMswServer } from "../../../test/msw.js"
import { withOrgDbContext } from "../../db/client.js"
import { repositories } from "../../db/schema/repositories.js"
import { repositoryCheckouts } from "../../db/schema/repository_checkouts.js"
import { workspaceSources } from "../../db/schema/workspace_sources.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { generateObjectId } from "../../lib/id.js"
import { seedServedWorkspace } from "../../test/knowledge-search-fixture.js"
import { callTool, connectToolClient } from "../../test/mcp-tool-client.js"
import { insertLinkedRepositoryRows } from "../../test/workspace-links-fixture.js"
import { findSymbolTool } from "./find-symbol.js"
import { listFilesTool } from "./list-files.js"
import { readFileTool } from "./read-file.js"
import { searchCodeTool } from "./search-code.js"

/*
 * A Workspace reads only the repositories that it links, also when another
 * repository of the org has a name that looks the same. msw stands for
 * codesearch and records the repository of each request.
 */

const GITHUB = "https://github.com/acme/shop"
/** The same owner and name on another host: the handles then have a host. */
const OTHER_HOST = "https://git.example.test/acme/shop"
/** Its path is the handle of the repository on GitHub. */
const NESTED = "https://git.example.test/github.com/acme/shop"
/** No Workspace links these. Each looks like a linked one, and is older. */
const UNLINKED = [
  // A handle ignores the port, the scheme and the letter case.
  "https://git.example.test:8443/github.com/acme/shop",
  "http://git.example.test/github.com/acme/shop",
  "https://git.example.test/github.com/acme/Shop",
  // The host and the path of `ONE_LABEL` are its owner and name.
  "https://github.com/git/shop",
]
const ONE_LABEL = "http://git/shop"
/** Its path starts with the owner and the name of `GITHUB`. */
const LONGER = "https://github.com/acme/shop/extra"
/** The stored URL of a source whose URL ends in `.git.git`. */
const SUFFIX = "https://github.com/acme/shop.git"

const server = useMswServer()
let seed: SeededOrg
let allWorkspaceId: string
/** The repository id and the Zoekt id of each indexed URL. */
const ids = new Map<string, { repository: string; zoekt: number }>()
let requests: { url: string; repoIds: unknown }[] = []

/** Set the status of the source that links `GITHUB` and `OTHER_HOST`. */
const setSourceOfAll = (status: "ok" | "out_of_access") =>
  withOrgDbContext(seed.orgId, (db) =>
    db
      .update(workspaceSources)
      .set({ status })
      .where(eq(workspaceSources.workspaceId, allWorkspaceId)),
  )

/** The URLs of the repositories that the requests of a call read. */
const readUrls = () =>
  [...ids]
    .filter(([, { repository, zoekt }]) =>
      requests.some(
        ({ url, repoIds }) =>
          url.includes(repository) ||
          (Array.isArray(repoIds) && repoIds.includes(zoekt)),
      ),
    )
    .map(([url]) => url)

beforeAll(async () => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
  vi.stubEnv("CODESEARCH_URL", "http://codesearch.test")
  seed = await seedOrg()
  const links = {
    all: [GITHUB, OTHER_HOST],
    nested: [NESTED],
    suffix: [SUFFIX],
    longer: [LONGER],
    "one-label": [ONE_LABEL],
    "no-link": [],
  }
  for (const [slug, urls] of Object.entries(links)) {
    const { workspaceId } = await seedServedWorkspace({
      seed,
      slug,
      sha: "a".repeat(40),
    })
    if (slug === "all") allWorkspaceId = workspaceId
    await withOrgDbContext(seed.orgId, (db) =>
      insertLinkedRepositoryRows(
        db,
        urls.map((gitUrl) => ({ orgId: seed.orgId, workspaceId, gitUrl })),
      ),
    )
  }
  for (const [index, gitUrl] of [
    GITHUB,
    ...UNLINKED,
    OTHER_HOST,
    NESTED,
  ].entries()) {
    const repository = generateObjectId("repo")
    await withOrgDbContext(seed.orgId, async (db) => {
      await db.insert(repositories).values({
        id: repository,
        orgId: seed.orgId,
        name: gitUrl,
        gitUrl,
        createdAt: new Date(Date.UTC(2026, 0, 1 + index)),
      })
      const [checkout] = await db
        .insert(repositoryCheckouts)
        .values({
          id: generateObjectId("checkout"),
          orgId: seed.orgId,
          repositoryId: repository,
          checkoutKey: "default",
          ref: "main",
          commitSha: String(index).repeat(40),
        })
        .returning({ zoekt: repositoryCheckouts.zoektRepoId })
      if (!checkout) throw new Error("No checkout")
      ids.set(gitUrl, { repository, zoekt: checkout.zoekt })
    })
  }
})

beforeEach(() => {
  requests = []
  server.use(
    http.all("http://codesearch.test/*", async ({ request }) => {
      const body = (await request.json().catch(() => null)) as Record<
        string,
        unknown
      > | null
      requests.push({ url: request.url, repoIds: body?.RepoIDs })
      return HttpResponse.json({ error: "not found" }, { status: 404 })
    }),
  )
})

afterAll(async () => {
  if (seed) {
    await withOrgDbContext(seed.orgId, async (db) => {
      await db.delete(workspaces).where(eq(workspaces.orgId, seed.orgId))
      await db.delete(repositories).where(eq(repositories.orgId, seed.orgId))
    })
    await cleanupSeededOrg(seed)
  }
  vi.unstubAllEnvs()
})

describe.each([
  {
    tool: searchCodeTool,
    argsOf: (name: string) => ({
      query: "limit",
      mode: "literal",
      excludeRepositories: [],
      ...(name ? { repositories: [name] } : {}),
    }),
  },
  {
    tool: findSymbolTool,
    argsOf: (name: string) => ({
      symbol: "limit",
      relation: "definition",
      excludeRepositories: [],
      ...(name ? { repositories: [name] } : {}),
    }),
  },
  {
    tool: listFilesTool,
    argsOf: (name: string) => ({ repository: name }),
  },
  {
    tool: readFileTool,
    argsOf: (name: string) => ({
      refs: [`${name}:src/a.ts`],
      excludeRepositories: [],
    }),
  },
])("$tool.name", ({ tool, argsOf }) => {
  it.each([
    ["nested", "ok"],
    ["suffix", "ok"],
    // The checkout of the other repository stays when its access ends.
    ["suffix", "out_of_access"],
    ["longer", "ok"],
    ["one-label", "ok"],
  ] as const)(
    "reads no repository that the Workspace %s does not link, when the source of that repository is %s",
    async (workspace, status) => {
      await setSourceOfAll(status)
      const client = await connectToolClient(seed, tool)
      try {
        for (const name of [
          // No name, for the tools that then read each linked repository.
          ...(tool === searchCodeTool || tool === findSymbolTool ? [""] : []),
          "shop",
          "acme/shop",
          "github.com/acme/shop",
          "acme/shop/extra",
          "git/shop",
          // A ref takes no URL.
          ...(tool === readFileTool ? [] : [GITHUB, LONGER, ONE_LABEL]),
        ]) {
          await callTool(client, tool.name, {
            org: seed.orgSlug,
            workspace,
            ...argsOf(name),
          })
          expect(
            readUrls().filter(
              (url) => workspace !== "nested" || url !== NESTED,
            ),
            `repository "${name}"`,
          ).toEqual([])
        }
      } finally {
        await client.close()
        await setSourceOfAll("ok")
      }
    },
  )

  it("reads each linked repository by its URL", async () => {
    const client = await connectToolClient(seed, tool)
    try {
      for (const [workspace, url] of [
        ["all", GITHUB],
        ["all", OTHER_HOST],
        ["nested", NESTED],
      ] as const) {
        requests = []
        await callTool(client, tool.name, {
          org: seed.orgSlug,
          workspace,
          // A ref takes the handle, which has no scheme.
          ...argsOf(tool === readFileTool ? url.replace("https://", "") : url),
        })
        expect(readUrls(), url).toEqual([url])
      }
    } finally {
      await client.close()
    }
  })
})

it.each([
  [searchCodeTool, { query: "limit", mode: "literal" }, "files"],
  [findSymbolTool, { symbol: "limit", relation: "definition" }, "results"],
] as const)(
  "$name tells no linked repository, no index yet, and no match apart",
  async (tool, args, list) => {
    server.use(
      http.post("http://codesearch.test/search", () =>
        HttpResponse.json({ Result: { Files: [] } }),
      ),
      http.post("http://codesearch.test/:repository/graph", () =>
        HttpResponse.json({ ok: true, results: [] }),
      ),
    )
    const client = await connectToolClient(seed, tool)
    const call = async (workspace: string) =>
      (
        await callTool(client, tool.name, {
          org: seed.orgSlug,
          workspace,
          excludeRepositories: [],
          ...args,
        })
      ).structuredContent
    try {
      const noLink = await call("no-link")
      expect(noLink).toMatchObject({ [list]: [], skipped: [] })
      expect(noLink?.hint).toMatch(
        /^This Workspace has no linked code repository .*Add repositories.*\/docs\/workspaces\/linked-repositories$/,
      )

      const notIndexed = await call("longer")
      expect(notIndexed).toMatchObject({
        [list]: [],
        skipped: [{ reason: "not_indexed" }],
      })
      expect(notIndexed).not.toHaveProperty("hint")

      const noMatch = await call("all")
      expect(noMatch).toMatchObject({ [list]: [], skipped: [] })
      expect(noMatch).not.toHaveProperty("hint")
    } finally {
      await client.close()
    }
  },
)
