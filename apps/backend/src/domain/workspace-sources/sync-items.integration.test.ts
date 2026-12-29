import { afterAll, beforeAll, expect, it } from "vitest"

import { getConnectionSyncStatus } from "../../models/connection-source-sync.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { gitBlobSha } from "./stamp-sources.js"
import { sourceItemsStatus, syncSourceItems } from "./sync-items.js"

let seed: Awaited<ReturnType<typeof seedSourcesOrg>>
beforeAll(async () => {
  seed = await seedSourcesOrg("wsrc_items")
})
afterAll(async () => {
  await seed.cleanup()
})

const root = (name: string) => `buildkite/pipelines/${name}/`

it("stops at 64 MiB after a complete item, and starts the next sync with the items that wait", async () => {
  const connectionId = await seed.addConnection("buildkite", {
    apiTokenEnc: "enc",
    organizationSlug: "acme",
    status: "installed",
  })
  const connection = {
    provider: "buildkite" as const,
    orgId: seed.orgId,
    connectionId,
  }
  // The large item changes in each sync.
  let round = 0
  const contents: Record<string, () => string> = {
    large: () => `${round}`.padEnd(65 * 1024 * 1024, "x"),
    second: () => "Second",
    third: () => "Third",
  }
  const tree = new Map([[`${root("third")}build.md`, "Before"]])
  const sync = async (skip?: string) => {
    round += 1
    const reads: string[] = []
    const result = await syncSourceItems({
      ...connection,
      items: Object.keys(contents).map((key) => ({ key, root: root(key) })),
      skip: (item) => item.key === skip,
      sourceSync: (
        await getConnectionSyncStatus({ type: "buildkite", ...connection })
      ).sourceSync,
      countFailures: true,
      existing: [...tree].map(([path, content]) => ({
        path,
        sha: gitBlobSha(content),
      })),
      read: async (item) => {
        reads.push(item.key)
        const content = contents[item.key]?.() ?? ""
        return { files: [{ path: `${item.root}build.md`, content }] }
      },
      isRevoked: () => false,
      markRevoked: async () => undefined,
    })
    if (!("files" in result)) throw new Error("Expected files")
    for (const file of result.files) tree.set(file.path, file.content)
    return { ...result, reads }
  }
  const status = (names: string[]) =>
    sourceItemsStatus({
      ...connection,
      roots: names.map(root),
      reconnectDetail: "Reconnect",
    })

  expect(await sync()).toMatchObject({
    reads: ["large"],
    deletePaths: [],
    keepPaths: [root("second"), root("third")],
    continueLater: true,
  })
  expect(tree.get(`${root("third")}build.md`)).toBe("Before")
  expect(await status(["large", "second"])).toEqual({
    status: "ok",
    detail: expect.stringContaining("not complete. ctxpipe reads 1 of its 2"),
  })
  expect(await status(["large"])).toBeNull()

  // An event that skips a waiting item leaves it waiting.
  expect((await sync("second")).reads).toEqual(["third", "large"])
  expect(await status(["second"])).not.toBeNull()

  const last = await sync()
  expect(last.reads).toEqual(["second", "large"])
  expect(tree.get(`${root("second")}build.md`)).toBe("Second")
  expect(tree.get(`${root("third")}build.md`)).toBe("Third")

  // Unchanged files take no part of the limit.
  contents.large = () => "Small"
  const complete = await sync()
  expect(complete.reads).toEqual(["third", "large", "second"])
  expect(complete.files.map(({ path }) => path)).toEqual([
    `${root("large")}build.md`,
  ])
  expect(complete.continueLater).toBeUndefined()
  expect(await status(["large", "second", "third"])).toBeNull()
})

it("reads the items in the order in which they started to wait, and keeps an item that a sync does not select", async () => {
  const connection = {
    orgId: seed.orgId,
    connectionId: await seed.addConnection("buildkite", {
      apiTokenEnc: "enc",
      organizationSlug: "acme",
      status: "installed",
    }),
  }
  const large = "x".repeat(65 * 1024 * 1024)
  const sync = async (names: string[], heldBytes?: number) => {
    const reads: string[] = []
    await syncSourceItems({
      provider: "buildkite",
      ...connection,
      items: names.map((key) => ({ key, root: root(key) })),
      sourceSync: (
        await getConnectionSyncStatus({ type: "buildkite", ...connection })
      ).sourceSync,
      countFailures: true,
      existing: [],
      heldBytes,
      read: async (item) => {
        reads.push(item.key)
        return {
          files: [
            {
              path: `${item.root}build.md`,
              content: item.key === "small" ? "Small" : large,
            },
          ],
        }
      },
      isRevoked: () => false,
      markRevoked: async () => undefined,
    })
    return reads
  }
  const all = ["large-1", "large-2", "small"]
  expect(await sync(all)).toEqual(["large-1"])
  expect(await sync(["large-1"])).toEqual(["large-1"])
  expect(await sync(all)).toEqual(["large-2"])
  expect(await sync(all)).toEqual(["small", "large-1"])
  // The new stamps of the sync already fill the limit: each item waits.
  expect(await sync(all, 64 * 1024 * 1024)).toEqual([])
  expect(await sync(all)).toEqual(["large-2"])
})
