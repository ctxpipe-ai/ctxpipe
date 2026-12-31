import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { and, eq, sql } from "drizzle-orm"
import type { PgUpdateSetSource } from "drizzle-orm/pg-core"
import { http, HttpResponse } from "msw"
import { beforeAll, expect, it } from "vitest"

import { withOrgIdContext } from "../../auth/withAuth.js"
import { parseEnv } from "../../config/env.js"
import { getSystemDb, withOrgDbContext } from "../../db/client.js"
import { connections } from "../../db/schema/connections.js"
import { workspaceSources } from "../../db/schema/workspace_sources.js"
import { workspaces, workspaceWriteJobs } from "../../db/schema/workspaces.js"
import { generateObjectId } from "../../lib/id.js"
import {
  listWorkspaceSourceRows,
  replaceWorkspaceSourceRows,
} from "../../models/workspace-sources.js"
import { reconcileWorkspaceWriteJob } from "../../models/workspace-write-jobs.js"
import { openWorkflowNamespaceId } from "../../openworkflow/namespace.js"
import { workspaceHydrate } from "../../openworkflow/workflows/workspace-hydrate.js"
import { withNativeHydrationFixture } from "../../test/native-hydration-fixture.js"
import { nextRelinkFields } from "../workspaces/relink.js"
import type { WorkspaceRevision } from "../workspaces/revision.js"
import { SOURCE_ADAPTERS } from "./adapter.js"
import { stampSources } from "./stamp-sources.js"
import { cleanupRemovedSources, syncConnectionSources } from "./sync.js"
import { readWorkspaceBlobs, writeWorkspaceSlice } from "./write-slice.js"

beforeAll(() => {
  if (!process.env.DATABASE_URL)
    throw new Error("DATABASE_URL is required: run pnpm dev:infra")
})

type Fixture = Parameters<Parameters<typeof withNativeHydrationFixture>[1]>[0]

/** Run the queued connector mirror command of the Workspace to its end. */
async function runConnectorMirror(f: Fixture, jobId: string) {
  const { BackendPostgres } = await import("openworkflow/postgres")
  const { OpenWorkflow } = await import("openworkflow")
  const backend = await BackendPostgres.connect(f.databaseUrl, {
    namespaceId: openWorkflowNamespaceId(),
    runMigrations: false,
  })
  const runner = new OpenWorkflow({ backend })
  const { workspaceConnectorMirror } =
    await import("../../openworkflow/workflows/workspace-connector-mirror.js")
  const { workspaceSemanticMerge } =
    await import("../../openworkflow/workflows/workspace-semantic-merge.js")
  runner.implementWorkflow(
    workspaceConnectorMirror.spec,
    workspaceConnectorMirror.fn,
  )
  // When the head moved after the queue, the commit merges onto it.
  runner.implementWorkflow(
    workspaceSemanticMerge.spec,
    workspaceSemanticMerge.fn,
  )
  const worker = runner.newWorker({ concurrency: 1 })
  try {
    await worker.start()
    await expect
      .poll(
        () => withOrgIdContext(f.org, () => reconcileWorkspaceWriteJob(jobId)),
        { timeout: 30_000 },
      )
      .toMatchObject({ status: "completed" })
  } finally {
    await worker.stop()
    await backend.stop()
  }
}

async function connectorMirrorJobs(f: Fixture) {
  return withOrgDbContext(f.org.id, (db) =>
    db
      .select({ id: workspaceWriteJobs.id })
      .from(workspaceWriteJobs)
      .where(
        and(
          eq(workspaceWriteJobs.workspaceId, f.workspaceId),
          eq(workspaceWriteJobs.kind, "connector_mirror"),
        ),
      ),
  )
}

it(
  "queues the connector mirror commit from a workflow step, where no request logger exists",
  { timeout: 60_000 },
  async () => {
    await withNativeHydrationFixture(
      { github: true, githubWriteView: "writable", writeStatus: "writable" },
      async (f) => {
        await f.publish()
        mkdirSync(join(f.directory, ".ctxpipe"), { recursive: true })
        writeFileSync(
          join(f.directory, ".ctxpipe/sources.yaml"),
          [
            "version: 1",
            "sources:",
            "  - id: issues",
            "    provider: linear",
            "    connection: con_linear",
            "    teams: [ENG]",
            "",
          ].join("\n"),
        )
        f.git("add", ".ctxpipe/sources.yaml")
        f.git(
          "-c",
          "user.name=Human",
          "-c",
          "user.email=human@example.test",
          "commit",
          "-m",
          "Add the Linear source",
        )
        f.git("push", f.remote, "HEAD:refs/heads/main")
        const sourcesRevision = f.git("rev-parse", "HEAD")

        // The sources sync calls the writer like this: no withLogger, no Hono.
        const result = await writeWorkspaceSlice(
          {
            orgId: f.org.id,
            workspaceId: f.workspaceId,
            provider: "linear",
            connectionId: "con_linear",
            files: [{ path: "linear/teams/ENG/README.md", content: "# ENG\n" }],
            ownedPrefixes: ["linear/teams/ENG/"],
            keepPrefixes: [],
            sourcesRevision,
          },
          parseEnv(process.env),
        )

        expect(result).toEqual({ queued: true })
        const jobs = await withOrgDbContext(f.org.id, (db) =>
          db
            .select({ kind: workspaceWriteJobs.kind })
            .from(workspaceWriteJobs)
            .where(
              and(
                eq(workspaceWriteJobs.workspaceId, f.workspaceId),
                eq(workspaceWriteJobs.kind, "connector_mirror"),
              ),
            ),
        )
        expect(jobs).toHaveLength(1)
      },
    )
  },
)

it(
  "removes the files of a removed source when the sources file changes again before the cleanup",
  { timeout: 90_000 },
  async () => {
    const entry = (id: string, team: string) =>
      `  - {id: ${id}, provider: linear, connection: con_linear, teams: [${team}]}`
    await withNativeHydrationFixture(
      {
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        files: [
          { path: "linear/teams/ENG/README.md", body: "# ENG\n" },
          { path: "knowledge/owner.md", body: "# Owner\n" },
        ],
      },
      async (f) => {
        await f.publish()
        mkdirSync(join(f.directory, ".ctxpipe"), { recursive: true })
        const commitSources = (lines: string[], message: string) => {
          writeFileSync(
            join(f.directory, ".ctxpipe/sources.yaml"),
            ["version: 1", "sources:", ...lines, ""].join("\n"),
          )
          f.git("add", ".ctxpipe/sources.yaml")
          f.git(
            "-c",
            "user.name=Human",
            "-c",
            "user.email=human@example.test",
            "commit",
            "-m",
            message,
          )
          f.git("push", f.remote, "HEAD:refs/heads/main")
          return f.git("rev-parse", "HEAD")
        }
        commitSources([entry("x", "ENG")], "Add X")
        // R1 removes X and queues its cleanup; R2 edits the file again
        // before the cleanup runs.
        const removedAt = commitSources([entry("y", "OPS")], "Remove X")
        commitSources([entry("y", "OPS"), entry("z", "WEB")], "Add Z")

        const env = parseEnv(process.env)
        const writes = await cleanupRemovedSources({
          orgId: f.org.id,
          workspaceId: f.workspaceId,
          revision: removedAt,
          removed: [
            {
              provider: "linear",
              connectionId: "con_linear",
              scope: { teams: ["ENG"] },
            },
          ],
          adapters: SOURCE_ADAPTERS,
          write: async (write) => {
            expect(await writeWorkspaceSlice(write, env)).toEqual({
              queued: true,
            })
          },
        })
        expect(writes).toHaveLength(1)
        // The file changes again between the queue and the commit.
        commitSources(
          [entry("y", "OPS"), entry("z", "WEB"), entry("w", "DOC")],
          "Add W",
        )

        const [job] = await connectorMirrorJobs(f)
        if (!job) throw new Error("Expected a queued cleanup")
        await runConnectorMirror(f, job.id)
        expect(
          f
            .git("--git-dir", f.remote, "ls-tree", "-r", "--name-only", "main")
            .split("\n"),
        ).toEqual([".ctxpipe/sources.yaml", "knowledge/owner.md"])
      },
    )
  },
)

it(
  "drops the write when a file under sources/ changed after the rows' revision",
  { timeout: 60_000 },
  async () => {
    await withNativeHydrationFixture(
      { github: true, githubWriteView: "writable", writeStatus: "writable" },
      async (f) => {
        await f.publish()
        const commit = (path: string, text: string, message: string) => {
          mkdirSync(join(f.directory, path, ".."), { recursive: true })
          writeFileSync(join(f.directory, path), text)
          f.git("add", path)
          f.git(
            "-c",
            "user.name=Human",
            "-c",
            "user.email=human@example.test",
            "commit",
            "-m",
            message,
          )
          f.git("push", f.remote, "HEAD:refs/heads/main")
          return f.git("rev-parse", "HEAD")
        }
        const sourcesRevision = commit(
          "sources/linear/eng.md",
          "---\nprovider: linear\nconnection: con_linear\nteams: [ENG]\n---\n",
          "Add the Linear source",
        )
        // A person narrows the source after the projection planned the write.
        commit(
          "sources/linear/eng.md",
          "---\nprovider: linear\nconnection: con_linear\nteams: [OPS]\n---\n",
          "Change the Linear source",
        )
        const write = {
          orgId: f.org.id,
          workspaceId: f.workspaceId,
          provider: "linear" as const,
          connectionId: "con_linear",
          files: [{ path: "linear/teams/ENG/README.md", content: "# ENG\n" }],
          ownedPrefixes: ["linear/teams/ENG/"],
          keepPrefixes: [],
        }
        const env = parseEnv(process.env)

        expect(
          await writeWorkspaceSlice({ ...write, sourcesRevision }, env),
        ).toEqual({ queued: false })
        const jobs = await withOrgDbContext(f.org.id, (db) =>
          db
            .select({ kind: workspaceWriteJobs.kind })
            .from(workspaceWriteJobs)
            .where(
              and(
                eq(workspaceWriteJobs.workspaceId, f.workspaceId),
                eq(workspaceWriteJobs.kind, "connector_mirror"),
              ),
            ),
        )
        expect(jobs).toHaveLength(0)

        // A change outside sources/ does not stop the write.
        const head = commit("notes.md", "Notes\n", "Add notes")
        commit("other.md", "Other\n", "Add other")
        expect(
          await writeWorkspaceSlice({ ...write, sourcesRevision: head }, env),
        ).toEqual({ queued: true })
      },
    )
  },
)

it(
  "refuses a slice file or deleted path outside the owned paths",
  { timeout: 60_000 },
  async () => {
    await withNativeHydrationFixture(
      {
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        files: [{ path: "linear/teams/OPS/README.md", body: "# OPS\n" }],
      },
      async (f) => {
        await f.publish()
        const write = {
          orgId: f.org.id,
          workspaceId: f.workspaceId,
          provider: "linear" as const,
          connectionId: "con_linear",
          ownedPrefixes: ["linear/teams/ENG/"],
          keepPrefixes: [],
          sourcesRevision: f.git("rev-parse", "HEAD"),
        }
        const env = parseEnv(process.env)

        await expect(
          writeWorkspaceSlice(
            {
              ...write,
              files: [{ path: "linear/teams/OPS/README.md", content: "# X\n" }],
            },
            env,
          ),
        ).rejects.toThrow("The linear sync refused an unsafe path.")
        await expect(
          writeWorkspaceSlice(
            {
              ...write,
              files: [],
              deletePaths: ["linear/teams/OPS/README.md"],
            },
            env,
          ),
        ).rejects.toThrow("The linear sync refused an unsafe path.")
        // A delete that starts with an owned path but leaves it.
        for (const path of [
          "linear/teams/ENG/../OPS/README.md",
          "linear/teams/ENG/./../OPS/README.md",
          "linear/teams/ENG//README.md",
          "linear/teams/ENG/..\\OPS\\README.md",
          "linear/teams/ENG/.git/config",
          "linear/teams/ENG/README.md/",
        ])
          await expect(
            writeWorkspaceSlice(
              { ...write, files: [], deletePaths: [path] },
              env,
            ),
          ).rejects.toThrow("The linear sync refused an unsafe path.")
        expect(await connectorMirrorJobs(f)).toEqual([])
      },
    )
  },
)

it(
  "writes a slice file as a regular file over a symlink",
  { timeout: 90_000 },
  async () => {
    await withNativeHydrationFixture(
      {
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        files: [
          { path: "knowledge/owner.md", body: "# Owner\n" },
          {
            path: "linear/teams/ENG/README.md",
            body: "../../../knowledge/owner.md",
            mode: "120000",
          },
        ],
      },
      async (f) => {
        await f.publish()
        const result = await writeWorkspaceSlice(
          {
            orgId: f.org.id,
            workspaceId: f.workspaceId,
            provider: "linear",
            connectionId: "con_linear",
            files: [{ path: "linear/teams/ENG/README.md", content: "# ENG\n" }],
            ownedPrefixes: ["linear/teams/ENG/"],
            keepPrefixes: [],
            sourcesRevision: f.git("rev-parse", "HEAD"),
          },
          parseEnv(process.env),
        )
        expect(result).toEqual({ queued: true })
        const [job] = await connectorMirrorJobs(f)
        if (!job) throw new Error("Expected a queued connector mirror")

        await runConnectorMirror(f, job.id)

        expect(
          f.git(
            "--git-dir",
            f.remote,
            "ls-tree",
            "main",
            "linear/teams/ENG/README.md",
          ),
        ).toMatch(/^100644 blob /)
      },
    )
  },
)

it(
  "deletes a dot file and a name that NFC changes inside a managed folder",
  { timeout: 90_000 },
  async () => {
    // Names that a sync does not write, but that can exist in the tree.
    const odd = ["linear/teams/ENG/.notes.md", "linear/teams/ENG/cafe\u0301.md"]
    await withNativeHydrationFixture(
      {
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        files: [
          { path: "linear/teams/ENG/README.md", body: "# ENG\n" },
          ...odd.map((path) => ({ path, body: "# Odd\n" })),
        ],
      },
      async (f) => {
        await f.publish()
        // A full-replace sync of ENG: the fetch no longer has these files.
        const synced = await writeWorkspaceSlice(
          {
            orgId: f.org.id,
            workspaceId: f.workspaceId,
            provider: "linear",
            connectionId: "con_linear",
            files: [
              { path: "linear/teams/ENG/README.md", content: "# ENG 2\n" },
            ],
            ownedPrefixes: ["linear/teams/ENG/"],
            keepPrefixes: [],
            deletePaths: odd,
            sourcesRevision: f.git("rev-parse", "HEAD"),
          },
          parseEnv(process.env),
        )
        expect(synced).toEqual({ queued: true })
        const [job] = await connectorMirrorJobs(f)
        if (!job) throw new Error("Expected a queued connector mirror")
        await runConnectorMirror(f, job.id)
        expect(
          f
            .git("--git-dir", f.remote, "ls-tree", "-r", "--name-only", "main")
            .split("\n")
            .filter((path) => path.startsWith("linear/teams/ENG/")),
        ).toEqual(["linear/teams/ENG/README.md"])
      },
    )
  },
)

it(
  "skips the restamp of a file that the write seam refuses and restamps the others",
  { timeout: 90_000 },
  async () => {
    const page = (title: string) => `---\nsource: linear\n---\n# ${title}\n`
    // Stamped with a source path from before a rename.
    const old = (title: string) =>
      stampSources(page(title), ["sources/linear/before.md"])
    const dotted = "linear/teams/ENG/.notes.md"
    await withNativeHydrationFixture(
      {
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        files: [
          { path: "linear/teams/ENG/ok.md", body: old("ok") },
          { path: dotted, body: old("notes") },
        ],
      },
      async (f) => {
        await f.publish()
        const revision = f.git("rev-parse", "HEAD")
        await replaceWorkspaceSourceRows({
          orgId: f.org.id,
          workspaceId: f.workspaceId,
          revision,
          rows: [
            {
              sourceKey: "sources/linear/eng.md",
              provider: "linear",
              connectionId: "con_linear",
              scope: { teams: ["ENG"] },
              status: "ok",
              statusDetail: null,
            },
          ],
        })
        const env = parseEnv(process.env)
        const synced = await syncConnectionSources({
          orgId: f.org.id,
          connectionId: "con_linear",
          env,
          adapter: {
            provider: "linear",
            managedPaths: () => ["linear/teams/ENG/"],
            // An incremental patch: the adapter writes nothing again.
            fetch: async () => ({ files: [], deletePaths: [] }),
          },
          write: async (write) => {
            expect(await writeWorkspaceSlice(write, env)).toEqual({
              queued: true,
            })
          },
          readExisting: (workspaceId, owners) =>
            readWorkspaceBlobs({ orgId: f.org.id, workspaceId, env, owners }),
        })
        expect(synced.workspaces).toEqual([f.workspaceId])
        const [job] = await connectorMirrorJobs(f)
        if (!job) throw new Error("Expected a queued connector mirror")
        await runConnectorMirror(f, job.id)
        const show = (path: string) =>
          f.git("--git-dir", f.remote, "show", `main:${path}`)
        expect(show("linear/teams/ENG/ok.md")).toBe(
          stampSources(page("ok"), ["sources/linear/eng.md"]).trim(),
        )
        expect(show(dotted)).toBe(old("notes").trim())
      },
    )
  },
)

it(
  "keeps a file removed that another writer removes while the sync reads the provider",
  { timeout: 90_000 },
  async () => {
    const removed = "linear/teams/ENG/issues/removed--1.md"
    const kept = "linear/teams/ENG/issues/kept--2.md"
    await withNativeHydrationFixture(
      {
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        files: [
          { path: removed, body: "# Removed\n" },
          { path: kept, body: "# Kept\n" },
        ],
      },
      async (f) => {
        await f.publish()
        await replaceWorkspaceSourceRows({
          orgId: f.org.id,
          workspaceId: f.workspaceId,
          revision: f.git("rev-parse", "HEAD"),
          rows: [
            {
              sourceKey: "sources/linear/eng.md",
              provider: "linear",
              connectionId: "con_linear",
              scope: { teams: ["ENG"] },
              status: "ok",
              statusDetail: null,
            },
          ],
        })
        const env = parseEnv(process.env)
        await syncConnectionSources({
          orgId: f.org.id,
          connectionId: "con_linear",
          env,
          adapter: {
            provider: "linear",
            managedPaths: () => ["linear/teams/ENG/"],
            fetch: async () => {
              f.git("reset", "--hard", "-q", "HEAD")
              f.git("rm", "-q", removed)
              f.git(
                "-c",
                "user.name=Other",
                "-c",
                "user.email=other@example.test",
                "commit",
                "-m",
                "Remove an issue",
              )
              f.git("push", f.remote, "HEAD:refs/heads/main")
              return [
                { path: removed, content: "# Removed, read before\n" },
                { path: kept, content: "# Kept, new text\n" },
              ]
            },
          },
          write: async (write) => {
            await writeWorkspaceSlice(write, env)
          },
          readExisting: (workspaceId, owners) =>
            readWorkspaceBlobs({ orgId: f.org.id, workspaceId, env, owners }),
        })
        const [job] = await connectorMirrorJobs(f)
        if (!job) throw new Error("Expected a queued connector mirror")
        await runConnectorMirror(f, job.id)
        expect(f.git("--git-dir", f.remote, "show", `main:${kept}`)).toContain(
          "# Kept, new text",
        )
        expect(
          f.git("--git-dir", f.remote, "ls-tree", "main", "--", removed),
        ).toBe("")
      },
    )
  },
)

it(
  "drops a write when a relink or a new root folder comes during the read, and syncs before the source rows have the new revision",
  { timeout: 90_000 },
  async () => {
    const sourcePath = "sources/linear/eng.md"
    const page = "---\nsource: linear\n---\n# Total\n"
    const connectionId = generateObjectId("con")
    await withNativeHydrationFixture(
      {
        github: true,
        githubWriteView: "writable",
        writeStatus: "writable",
        files: [
          {
            path: sourcePath,
            body: `---\nprovider: linear\nconnection: ${connectionId}\nteams: [ENG]\n---\n`,
          },
          // The other root folder has sources of its own.
          {
            path: `docs/${sourcePath}`,
            body: `---\nprovider: linear\nconnection: ${connectionId}\nteams: [HR]\n---\n`,
          },
        ],
      },
      async (f) => {
        await withOrgDbContext(f.org.id, (db) =>
          db.insert(connections).values({
            id: connectionId,
            orgId: f.org.id,
            type: "linear",
            config: { workspaceId: `org-${connectionId}`, status: "installed" },
          }),
        )
        const env = parseEnv(process.env)
        const sync = (duringRead?: () => Promise<unknown>) =>
          syncConnectionSources({
            orgId: f.org.id,
            connectionId,
            env,
            event: {},
            adapter: {
              provider: "linear",
              managedPaths: () => ["linear/teams/ENG/"],
              fetch: async () => {
                await duringRead?.()
                return {
                  files: [{ path: "linear/teams/ENG/total.md", content: page }],
                  deletePaths: [],
                }
              },
            },
            write: async (write) => {
              await writeWorkspaceSlice(write, env)
            },
          })
        const rows = () =>
          listWorkspaceSourceRows({
            orgId: f.org.id,
            workspaceId: f.workspaceId,
          })
        const projected = f.git("rev-parse", "HEAD")

        await f.publish()
        expect(await rows()).toMatchObject([
          { sourceKey: sourcePath, status: "ok", revision: projected },
        ])
        const [linked] = await withOrgDbContext(f.org.id, (db) =>
          db.select().from(workspaces).where(eq(workspaces.id, f.workspaceId)),
        )
        if (!linked) throw new Error("The Workspace is missing")
        const change = (values: PgUpdateSetSource<typeof workspaces>) =>
          withOrgDbContext(f.org.id, (db) =>
            db
              .update(workspaces)
              .set(values)
              .where(eq(workspaces.id, f.workspaceId)),
          )
        const next = nextRelinkFields()
        // The same repository again: only the generation shows the relink.
        for (const values of [next, { ...next, rootPath: "docs" }]) {
          await expect(sync(() => change(values))).rejects.toThrow(
            "The Workspace changed during the sync",
          )
          // The step runs again, and the rows do not count.
          expect(await sync()).toEqual({ fetchedScopes: 0, workspaces: [] })
          expect(await connectorMirrorJobs(f)).toEqual([])
          await change(linked)
        }
        // A relink after the read of the head, while the write is admitted.
        await expect(
          sync(async () => {
            f.server.use(
              http.get(
                "https://api.github.com/repos/fixture/:repo",
                async () => {
                  await change(next)
                  return HttpResponse.json({ message: "Bad" }, { status: 502 })
                },
              ),
            )
          }),
        ).rejects.toThrow("The write of the sources was not admitted")
        f.server.resetHandlers()
        expect(await connectorMirrorJobs(f)).toEqual([])
        await change(linked)
        // The Workspace has no readable revision.
        const lost = {
          orgId: f.org.id,
          workspaceId: generateObjectId("ws"),
          provider: "linear" as const,
          connectionId,
          files: [{ path: "linear/teams/ENG/total.md", content: page }],
          ownedPrefixes: ["linear/teams/ENG/"],
          keepPrefixes: [],
          sourcesRevision: projected,
        }
        await expect(
          writeWorkspaceSlice({ ...lost, generation: 1 }, env),
        ).rejects.toThrow("The Workspace changed during the sync")
        expect(await writeWorkspaceSlice(lost, env)).toEqual({ queued: false })
        writeFileSync(join(f.directory, "notes.md"), "Notes\n")
        f.git("add", "notes.md")
        f.git(
          "-c",
          "user.name=Other",
          "-c",
          "user.email=other@example.test",
          "commit",
          "-qm",
          "Add notes",
        )
        f.git("push", f.remote, "HEAD:refs/heads/main")
        const active = f.git("rev-parse", "HEAD")
        if (!linked.activeRevision) throw new Error("No active revision")
        await change({
          activeProjectionSha: active,
          activeRevision: { ...linked.activeRevision, sha: active },
        })
        expect(await rows()).toMatchObject([{ revision: projected }])
        expect(await sync()).toEqual({
          fetchedScopes: 1,
          workspaces: [f.workspaceId],
        })
        expect(await connectorMirrorJobs(f)).toHaveLength(1)

        // Before the upgrade: a new root folder at the same commit, and the
        // projection of its sources failed. The old rows have no generation.
        const moved = {
          ...linked.activeRevision,
          generation: 2,
          rootPath: "docs",
        }
        await change({
          rootPath: "docs",
          desiredGeneration: 2,
          activeRevision: moved,
        })
        await withOrgDbContext(f.org.id, (db) =>
          db
            .update(workspaceSources)
            .set({ state: {} })
            .where(eq(workspaceSources.workspaceId, f.workspaceId)),
        )
        const queued = () =>
          getSystemDb().execute<{
            input: {
              orgId: string
              workspaceId: string
              revision: WorkspaceRevision
              reproject?: true
            }
          }>(
            sql`select input from openworkflow.workflow_runs
              where starts_with(idempotency_key, ${`source-generation:${f.workspaceId}:`})`,
          )
        const skipped = { fetchedScopes: 0, workspaces: [] }
        // One open hydrate, also for two syncs at the same moment. Each one that
        // ended without a projection gives one more.
        const ended = ["failed", "canceled"]
        for (let runs = 1; runs <= 3; runs++) {
          expect(await Promise.all([sync(), sync()])).toEqual([
            skipped,
            skipped,
          ])
          expect(await sync()).toEqual(skipped)
          expect((await queued()).rows).toHaveLength(runs)
          const status = ended[runs - 1]
          if (status)
            await getSystemDb().execute(
              sql`update openworkflow.workflow_runs set status = ${status}
                where starts_with(idempotency_key, ${`source-generation:${f.workspaceId}:`})
                  and status = 'pending'`,
            )
        }
        const [hydrate] = (await queued()).rows
        if (!hydrate) throw new Error("Expected a queued hydrate")
        const handle = await f.runner.runWorkflow(
          workspaceHydrate.spec,
          hydrate.input,
        )
        await handle.result({ timeoutMs: 60_000 })
        expect(await rows()).toMatchObject([
          { scope: { teams: ["HR"] }, state: { generation: 2 } },
        ])
        expect(await sync()).toEqual({
          fetchedScopes: 1,
          workspaces: [f.workspaceId],
        })
      },
    )
  },
)
