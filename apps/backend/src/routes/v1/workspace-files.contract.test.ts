import { generateKeyPairSync } from "node:crypto"
import { rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

import type { OpenAPIHono } from "@hono/zod-openapi"
import { localProcessSandbox } from "@tanstack/ai-sandbox-local-process"
import { eq } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import { HttpNetworkFrame } from "msw/experimental"
import { setupServer } from "msw/node"
import { BackendPostgres } from "openworkflow/postgres"
import { expect, it } from "vitest"

import type { AppEnv } from "../../app/env.js"
import { parseEnv } from "../../config/env.js"
import { getSystemDb, withOrgDbContext } from "../../db/client.js"
import { organizations } from "../../db/schema/auth.js"
import { connections } from "../../db/schema/connections.js"
import {
  workspaceKnowledgeUnits,
  workspaces,
} from "../../db/schema/workspaces.js"
import { LEGACY_KNOWLEDGE_READ_ONLY } from "../../domain/workspaces/legacy-knowledge-overlay.js"
import { RAW_FILE_MAX_BYTES } from "../../domain/workspaces/raw-file.js"
import type { WorkspaceRevision } from "../../domain/workspaces/revision.js"
import { destroyWorkspaceSandbox } from "../../domain/workspaces/workspace-sandbox-cleanup.js"
import { generateObjectId } from "../../lib/id.js"
import { persistSandboxInstance } from "../../models/workspaces.js"
import { openWorkflowNamespaceId } from "../../openworkflow/namespace.js"
import { withNativeIndexFixture } from "../../test/native-index-fixture.js"
import { workspaceHttpApp } from "../../test/workspace-http-fixture.js"
import { workspaceFilesRoutes } from "./workspace-files-routes.js"

async function withFilesWorkspace(
  run: (fixture: {
    app: OpenAPIHono<AppEnv>
    orgId: string
    workspaceId: string
    revision: WorkspaceRevision
    directory: string
  }) => Promise<void>,
  extraFiles: Record<string, string | Uint8Array> = {},
) {
  await withNativeIndexFixture(
    async (f) => {
      await writeFile(join(f.remote, "AGENTS.md"), "# Future instructions\n")
      f.git("add", ".")
      f.git(
        "-c",
        "user.name=Contract",
        "-c",
        "user.email=contract@example.test",
        "commit",
        "-m",
        "Future files",
      )
      await withOrgDbContext(f.org.id, (db) =>
        db
          .update(workspaces)
          .set({
            workspaceRepositoryUrl: "file:///unavailable-replacement.git",
            desiredGeneration: 2,
            desiredSha: f.git("rev-parse", "HEAD"),
            desiredDefaultBranch: "main",
            hydrateStatus: "pending",
            writeStatus: "writable",
          })
          .where(eq(workspaces.id, f.workspaceId)),
      )
      await run({
        app: workspaceHttpApp(f.org, workspaceFilesRoutes),
        orgId: f.org.id,
        workspaceId: f.workspaceId,
        revision: f.revision,
        directory: f.directory,
      })
    },
    true,
    { "logo.png": Buffer.from("png\0bytes"), ...extraFiles },
  )
}

it(
  "serves the last indexed tree while the Workspace relinks",
  { timeout: 30_000 },
  async () => {
    await withFilesWorkspace(async ({ app, revision }) => {
      const response = await app.request("/workspaces/knowledge/files/tree")
      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 200,
        body: {
          sha: revision.sha,
          paths: ["AGENTS.md", "logo.png", "sample.js"],
        },
      })
    })
  },
)

it(
  "gives a text of ctxpipe when codesearch cannot read the repository",
  { timeout: 30_000 },
  async () => {
    await withFilesWorkspace(async ({ app }) => {
      let status = 0
      const failed = () =>
        HttpResponse.json({ error: "internal-detail" }, { status })
      const server = setupServer(
        http.get(`${process.env.CODESEARCH_URL}/:repositoryId/tree`, failed),
        http.post(
          `${process.env.CODESEARCH_URL}/:repositoryId/files-query`,
          failed,
        ),
      )
      server.listen({ onUnhandledFrame: "error" })
      try {
        const answers = []
        for (status of [404, 409, 500])
          for (const path of ["tree", "blob?path=AGENTS.md"]) {
            const response = await app.request(
              `/workspaces/knowledge/files/${path}`,
            )
            answers.push([response.status, await response.json()])
          }
        const notReady =
          "This Workspace repository is not ready to read. Try again later."
        const failure = "Could not read this Workspace repository."
        expect(answers).toEqual([
          [
            404,
            {
              error:
                "The files of this Workspace repository are not available now. Try again later.",
            },
          ],
          [
            404,
            {
              error: "The file or folder is not in this Workspace repository.",
            },
          ],
          [409, { error: notReady }],
          [409, { error: notReady }],
          [502, { error: failure }],
          [502, { error: failure }],
        ])
      } finally {
        server.close()
      }
    })
  },
)

it.each([
  [
    "published text",
    "AGENTS.md",
    200,
    {
      path: "AGENTS.md",
      body: "# Revision search contract\nUse amberquartz instructions.\n",
      binary: false,
    },
  ],
  [
    "binary files",
    "logo.png",
    200,
    { path: "logo.png", body: null, binary: true, size: 9 },
  ],
  ["missing files", "missing.md", 404, { error: "Not found" }],
  [
    "git metadata",
    ".git/config",
    400,
    { error: "A valid file path is required" },
  ],
  [
    "nested git metadata",
    "docs/.git/config",
    400,
    { error: "A valid file path is required" },
  ],
  [
    "path traversal",
    "../secret",
    400,
    { error: "A valid file path is required" },
  ],
])(
  "serves the indexed Files HTTP contract for %s",
  { timeout: 30_000 },
  async (_name, path, status, body) => {
    await withFilesWorkspace(async ({ app }) => {
      const response = await app.request(
        `/workspaces/knowledge/files/blob?path=${path}`,
      )
      expect({ status: response.status, body: await response.json() }).toEqual({
        status,
        body,
      })
    })
  },
)

const SANDBOXED =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox"

it(
  "serves raw file bytes with headers that never run them as a page",
  { timeout: 60_000 },
  async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
    await withFilesWorkspace(
      async ({ app }) => {
        const raw = async (path: string) => {
          const response = await app.request(
            `/workspaces/knowledge/files/raw?path=${encodeURIComponent(path)}`,
          )
          return {
            status: response.status,
            type: response.headers.get("content-type"),
            disposition: response.headers.get("content-disposition"),
            nosniff: response.headers.get("x-content-type-options"),
            csp: response.headers.get("content-security-policy"),
            body: Buffer.from(await response.arrayBuffer()).toString("latin1"),
          }
        }
        expect({
          png: await raw("logo.png"),
          svg: await raw("diagram.svg"),
          html: await raw("page.html"),
          unknown: await raw("data.bin"),
        }).toEqual({
          png: {
            status: 200,
            type: "image/png",
            disposition: `inline; filename="logo.png"; filename*=UTF-8''logo.png`,
            nosniff: "nosniff",
            csp: SANDBOXED,
            body: "png\0bytes",
          },
          svg: {
            status: 200,
            type: "image/svg+xml",
            disposition: `attachment; filename="diagram.svg"; filename*=UTF-8''diagram.svg`,
            nosniff: "nosniff",
            csp: SANDBOXED,
            body: svg,
          },
          html: {
            status: 200,
            type: "application/octet-stream",
            disposition: `attachment; filename="page.html"; filename*=UTF-8''page.html`,
            nosniff: "nosniff",
            csp: SANDBOXED,
            body: "<script>alert(1)</script>",
          },
          unknown: {
            status: 200,
            type: "application/octet-stream",
            disposition: `attachment; filename="data.bin"; filename*=UTF-8''data.bin`,
            nosniff: "nosniff",
            csp: SANDBOXED,
            body: "\u0000\u0001\u00ff",
          },
        })
      },
      {
        "diagram.svg": svg,
        "page.html": "<script>alert(1)</script>",
        "data.bin": Uint8Array.from([0, 1, 255]),
      },
    )
  },
)

it(
  "refuses a raw file over the size limit with a clear 413 and a size-only blob",
  { timeout: 60_000 },
  async () => {
    await withFilesWorkspace(
      async ({ app }) => {
        const read = async (kind: "raw" | "blob") => {
          const response = await app.request(
            `/workspaces/knowledge/files/${kind}?path=huge.png`,
          )
          return { status: response.status, body: await response.json() }
        }
        expect({ raw: await read("raw"), blob: await read("blob") }).toEqual({
          raw: {
            status: 413,
            body: {
              error:
                "This file is 10.0 MB. The Files pane sends files up to 10.0 MB. Clone the repository to get this file.",
            },
          },
          blob: {
            status: 200,
            body: {
              path: "huge.png",
              body: null,
              binary: true,
              size: RAW_FILE_MAX_BYTES + 1,
            },
          },
        })
      },
      { "huge.png": new Uint8Array(RAW_FILE_MAX_BYTES + 1) },
    )
  },
)

it.each([
  ["missing files", "missing.png", 404, { error: "Not found" }],
  [
    "git metadata",
    ".git/config",
    400,
    { error: "A valid file path is required" },
  ],
  [
    "path traversal",
    "../secret",
    400,
    { error: "A valid file path is required" },
  ],
])(
  "refuses raw reads of %s",
  { timeout: 30_000 },
  async (_name, path, status, body) => {
    await withFilesWorkspace(async ({ app }) => {
      const response = await app.request(
        `/workspaces/knowledge/files/raw?path=${path}`,
      )
      expect({ status: response.status, body: await response.json() }).toEqual({
        status,
        body,
      })
    })
  },
)

it(
  "answers 404 for raw and blob reads from another organization",
  { timeout: 30_000 },
  async () => {
    await withFilesWorkspace(async () => {
      const other = {
        id: generateObjectId("org"),
        slug: `other-${generateObjectId("org").slice(-8).toLowerCase()}`,
        name: "Other organization",
      }
      await getSystemDb()
        .insert(organizations)
        .values({ ...other, createdAt: new Date() })
      try {
        const app = workspaceHttpApp(other, workspaceFilesRoutes)
        const read = async (kind: "raw" | "blob") => {
          const response = await app.request(
            `/workspaces/knowledge/files/${kind}?path=logo.png`,
          )
          return { status: response.status, body: await response.json() }
        }
        expect({ raw: await read("raw"), blob: await read("blob") }).toEqual({
          raw: { status: 404, body: { error: "Not found" } },
          blob: { status: 404, body: { error: "Not found" } },
        })
      } finally {
        await getSystemDb()
          .delete(organizations)
          .where(eq(organizations.id, other.id))
      }
    })
  },
)

it(
  "reports clean Files status when no sandbox is attached",
  { timeout: 30_000 },
  async () => {
    await withFilesWorkspace(async ({ app, revision }) => {
      const response = await app.request("/workspaces/knowledge/files/status")
      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 200,
        body: { sha: revision.sha, source: "clean", items: [] },
      })
    })
  },
)

it(
  "keeps published Files status clean when a retired job sandbox has edits",
  { timeout: 30_000 },
  async () => {
    await withFilesWorkspace(async ({ app, orgId, workspaceId, revision }) => {
      const raw = await localProcessSandbox().create({ id: workspaceId })
      await persistSandboxInstance({
        id: workspaceId,
        kind: "job",
        workspaceId,
        orgId,
        provider: raw.provider,
        providerSandboxId: raw.id,
        state: "live",
        lastHeartbeatAt: new Date(),
      })
      try {
        await raw.process.exec(
          "git init -b main && git config user.name Contract && git config user.email contract@example.test",
        )
        await raw.fs.write("AGENTS.md", "# Published instructions\n")
        await raw.process.exec("git add . && git commit -m Published")
        await raw.fs.write("AGENTS.md", "# Edited instructions\n")
        await raw.fs.write("scratch.ts", "export {}\n")
        const dirty = await app.request("/workspaces/knowledge/files/status")
        expect(dirty.status).toBe(200)
        expect(await dirty.json()).toEqual({
          sha: revision.sha,
          source: "clean",
          items: [],
        })
      } finally {
        await destroyWorkspaceSandbox(workspaceId, orgId)
      }
    })
  },
)

it(
  "rejects Files write paths outside the repository",
  { timeout: 30_000 },
  async () => {
    await withFilesWorkspace(async ({ app }) => {
      const response = await app.request("/workspaces/knowledge/files/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "delete", path: "../secret" }),
      })
      expect(response.status).toBe(400)
    })
  },
)

// CTX-721: a source file grants data flow, so the Files route never writes
// sources/ to the default branch. A person changes it through a pull request.
it(
  "refuses each Files job that writes or deletes a source file",
  { timeout: 30_000 },
  async () => {
    const sourcePath = "sources/github/example-org/web.md"
    await withFilesWorkspace(
      async ({ app }) => {
        const results = []
        for (const job of [
          { op: "save", path: sourcePath, content: "changed\n" },
          { op: "create", path: "sources/github/new.md", kind: "file" },
          { op: "delete", path: sourcePath },
          { op: "rename", from: sourcePath, to: "knowledge/web.md" },
          { op: "rename", from: "AGENTS.md", to: "sources/AGENTS.md" },
          { op: "save", path: `docs/${sourcePath}`, content: "new\n" },
        ]) {
          const response = await app.request(
            "/workspaces/knowledge/files/jobs",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(job),
            },
          )
          results.push({ status: response.status, body: await response.json() })
        }
        expect(results).toEqual(
          Array(6).fill({
            status: 400,
            body: {
              error: expect.stringMatching(
                /^(docs\/)?sources\/\S+ is host-only\. Change it through a pull request\.$/,
              ),
            },
          }),
        )
      },
      { [sourcePath]: "---\nprovider: github\n---\n" },
    )
  },
)

it(
  "rejects edits when the Workspace has no supported write binding",
  { timeout: 30_000 },
  async () => {
    await withFilesWorkspace(async ({ app, orgId, workspaceId }) => {
      await withOrgDbContext(orgId, (db) =>
        db
          .update(workspaces)
          .set({ writeStatus: "read_only" })
          .where(eq(workspaces.id, workspaceId)),
      )
      const response = await app.request("/workspaces/knowledge/files/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          op: "save",
          path: "AGENTS.md",
          content: "# saved\n",
        }),
      })
      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 409,
        body: {
          error:
            "The write could not be queued. Refresh the Workspace and try again.",
        },
      })
    })
  },
)

it.each(["tree", "blob?path=AGENTS.md"])(
  "requires a published index for Files %s",
  { timeout: 30_000 },
  async (endpoint) => {
    await withNativeIndexFixture(async (f) => {
      const response = await workspaceHttpApp(
        f.org,
        workspaceFilesRoutes,
      ).request(`/workspaces/knowledge/files/${endpoint}`)
      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 409,
        body: {
          error:
            "This Workspace must finish indexing before its published files can be browsed.",
        },
      })
    }, false)
  },
)

it.each(["tree", "blob?path=AGENTS.md"])(
  "requires reindexing legacy Files %s",
  { timeout: 30_000 },
  async (endpoint) => {
    await withFilesWorkspace(async ({ app, orgId, workspaceId }) => {
      await withOrgDbContext(orgId, (db) =>
        db
          .update(workspaces)
          .set({ activeRevision: null })
          .where(eq(workspaces.id, workspaceId)),
      )
      const response = await app.request(
        `/workspaces/knowledge/files/${endpoint}`,
      )
      expect(response.status).toBe(409)
    })
  },
)

it.each(["writable", "read_only", "unknown"])(
  "durably queues a Files HTTP save with %s access and the literal edit payload",
  { timeout: 30_000 },
  async (writeStatus) => {
    const saved = {
      GITHUB_APP_ID: process.env.GITHUB_APP_ID,
      GITHUB_PRIVATE_KEY: process.env.GITHUB_PRIVATE_KEY,
    }
    const server = setupServer(
      http.post(
        "https://api.github.com/app/installations/123456790/access_tokens",
        () =>
          HttpResponse.json(
            {
              token: "fixture-files-write-token",
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
              permissions: { contents: "write", metadata: "read" },
            },
            { status: 201 },
          ),
      ),
      http.get("https://api.github.com/repos/fixture/files-contract", () =>
        HttpResponse.json({
          default_branch: "main",
          permissions: { push: true },
        }),
      ),
    )
    server.listen({
      // The app under test is on 127.0.0.1. Any other request fails: the
      // callback's `defaults.error()` only prints, so it throws the error.
      onUnhandledFrame({ frame, defaults }) {
        if (
          frame instanceof HttpNetworkFrame &&
          new URL(frame.data.request.url).hostname === "127.0.0.1"
        )
          return
        defaults.error()
        throw HttpResponse.error()
      },
    })
    try {
      process.env.GITHUB_APP_ID = "12346"
      process.env.GITHUB_PRIVATE_KEY = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      }).privateKey
      await withFilesWorkspace(async ({ app, orgId, workspaceId }) => {
        const connectionId = `con_${workspaceId}`
        await withOrgDbContext(orgId, async (db) => {
          await db.insert(connections).values({
            id: connectionId,
            orgId,
            type: "github",
            config: {
              installationId: 123456790,
              ingestAllRepositories: false,
              includeFutureRepos: false,
            },
          })
          await db
            .update(workspaces)
            .set({
              workspaceRepositoryUrl:
                "https://github.com/fixture/files-contract",
              githubConnectionId: connectionId,
              writeStatus,
            })
            .where(eq(workspaces.id, workspaceId))
        })
        const queue = await BackendPostgres.connect(
          parseEnv(process.env).DATABASE_URL,
          { namespaceId: openWorkflowNamespaceId(), runMigrations: false },
        )
        try {
          const response = await app.request(
            "/workspaces/knowledge/files/jobs",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                op: "save",
                path: "AGENTS.md",
                content: "# Saved instructions\n",
              }),
            },
          )
          expect(response.status).toBe(202)
          const queued = (await response.json()) as { jobId: string }
          expect(queued).toEqual({
            queued: true,
            jobId: expect.stringMatching(/^wjob_/),
          })
          await expect
            .poll(
              async () => {
                let after: string | undefined
                do {
                  const page = await queue.listWorkflowRuns({
                    limit: 100,
                    after,
                  })
                  const run = page.data.find(
                    (row) =>
                      row.input &&
                      typeof row.input === "object" &&
                      !Array.isArray(row.input) &&
                      row.input.workspaceId === workspaceId,
                  )
                  if (run) return run.input
                  after = page.pagination.next ?? undefined
                } while (after)
                return null
              },
              { timeout: 10_000 },
            )
            .toMatchObject({
              orgId,
              workspaceId,
              jobId: queued.jobId,
              revision: { access: "write-default", workspaceId },
              files: [{ path: "AGENTS.md", content: "# Saved instructions\n" }],
              deletePaths: [],
            })
        } finally {
          await queue.stop()
        }
      })
    } finally {
      server.close()
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  },
)

it(
  "serves indexed Files bytes after the remote disappears",
  { timeout: 60_000 },
  async () => {
    await withNativeIndexFixture(async (f) => {
      await rename(f.remote, `${f.remote}-unavailable`)
      const response = await workspaceHttpApp(
        f.org,
        workspaceFilesRoutes,
      ).request("/workspaces/knowledge/files/blob?path=AGENTS.md")
      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 200,
        body: {
          path: "AGENTS.md",
          body: "# Revision search contract\nUse amberquartz instructions.\n",
          binary: false,
        },
      })
    })
  },
)

it(
  "serves an empty indexed file as an empty body",
  { timeout: 30_000 },
  async () => {
    await withNativeIndexFixture(
      async (f) => {
        const response = await workspaceHttpApp(
          f.org,
          workspaceFilesRoutes,
        ).request("/workspaces/knowledge/files/blob?path=empty.txt")
        expect({
          status: response.status,
          body: await response.json(),
        }).toEqual({
          status: 200,
          body: { path: "empty.txt", body: "", binary: false },
        })
      },
      true,
      { "empty.txt": "" },
    )
  },
)

it(
  "does not acknowledge a Files save when write admission cannot queue it",
  { timeout: 30_000 },
  async () => {
    await withFilesWorkspace(async ({ app }) => {
      const response = await app.request("/workspaces/knowledge/files/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          op: "save",
          path: "AGENTS.md",
          content: "# Save must be admitted\n",
        }),
      })
      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 409,
        body: {
          error:
            "The write could not be queued. Refresh the Workspace and try again.",
        },
      })
    })
  },
)

it(
  "shows knowledge from before Workspaces read-only and refuses each Files job on its path",
  { timeout: 30_000 },
  async () => {
    await withFilesWorkspace(
      async ({ app, orgId, workspaceId, revision }) => {
        const path = "knowledge/services/tools-cli.md"
        await withOrgDbContext(orgId, (db) =>
          db.insert(workspaceKnowledgeUnits).values({
            servingId: `unit_legacy_${workspaceId}`,
            orgId,
            workspaceId,
            path,
            source: "legacy",
            body: "The release tools.",
            projectionSha: revision.sha,
          }),
        )
        const blob = await app.request(
          `/workspaces/knowledge/files/blob?path=${path}`,
        )
        expect({ status: blob.status, body: await blob.json() }).toEqual({
          status: 200,
          body: {
            path,
            body: "The release tools.",
            binary: false,
            readOnlyReason: LEGACY_KNOWLEDGE_READ_ONLY,
          },
        })
        for (const job of [
          { op: "save", path, content: "# Changed\n" },
          { op: "create", path, kind: "file", content: "# New\n" },
          { op: "delete", path },
          { op: "rename", from: path, to: "knowledge/services/tools.md" },
          // Other spellings of the same path, which the job makes canonical.
          { op: "save", path: ` ${path} `, content: "# Changed\n" },
          { op: "create", path: `${path}\n`, kind: "file", content: "# New\n" },
          { op: "save", path: `./${path}`, content: "# Changed\n" },
          { op: "save", path: path.replace("/", "//"), content: "# Changed\n" },
          { op: "rename", from: "notes/tools-cli.md", to: ` ${path}` },
          // A move whose destination is the main-era path.
          {
            op: "move",
            from: "notes/tools-cli.md",
            toDirectory: "knowledge/services",
          },
        ]) {
          const response = await app.request(
            "/workspaces/knowledge/files/jobs",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(job),
            },
          )
          expect({
            op: job.op,
            status: response.status,
            body: await response.json(),
          }).toEqual({
            op: job.op,
            status: 400,
            body: { error: LEGACY_KNOWLEDGE_READ_ONLY },
          })
        }
      },
      { "notes/tools-cli.md": "# Tools\n" },
    )
  },
)
