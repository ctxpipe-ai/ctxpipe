import { execFileSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { eq, sql } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import { setupServer } from "msw/node"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { executeRun, hydrateCommand } from "../../evals/knowledge/cli.js"
import { type Dataset, datasetSchema } from "../../evals/knowledge/dataset.js"
import { hydrateCorpora } from "../../evals/knowledge/hydrate.js"
import { ModelCalls } from "../../evals/knowledge/model-calls.js"
import type { Targets } from "../../evals/knowledge/runner.js"
import { getSystemDb, initDb, withOrgDbContext } from "../db/client.js"
import { organizations } from "../db/schema/auth.js"
import { EMBEDDING_DIMENSIONS } from "../db/schema/objects.js"
import { workspaces } from "../db/schema/workspaces.js"
import { migrateKnowledgeStore } from "../knowledge-store/migrate.js"
import { textEmbeddingConfig } from "../retrieval/embeddings/textEmbeddings.js"
import { startClickHouse, userUrl } from "../test/clickhouse.js"
import { startGitHttpServer } from "../test/git-http-server.js"
import { embedText, planeVector } from "../test/knowledge-search-fixture.js"
import { dropOrgGraph } from "../test/related-fixture.js"

/*
 * The hydrate of the knowledge eval harness (ADR-069 decision 3): a small
 * frozen context repo goes into both stacks through the real workflows
 * (real Git over HTTP, Postgres, FalkorDB and ClickHouse; msw answers for
 * the model). Then `run` answers its question on both arms.
 */

/** The eval org of this run. */
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const org = {
  id: `org_knowledge_eval_${suffix}`,
  slug: `knowledge-eval-${suffix}`,
  name: "Knowledge eval test",
}
const workspaceId = `ws_knowledge_eval_${suffix}_tiny`

// The worker of the hydrate takes the runs of its OpenWorkflow namespace,
// so the test has its own namespace, set before the client module loads.
vi.hoisted(() => {
  vi.stubEnv(
    "OPENWORKFLOW_NAMESPACE_ID",
    `knowledge-eval-hydrate-${process.pid}`,
  )
})

const MODEL_URL = "https://hydrate-model.test/v1"
/** The embedding endpoint of the old stack fails. */
let failOldStack = false
/** The body of each embedding request. */
const embeddingBodies: {
  model: string
  input: string[]
  dimensions?: number
  provider?: unknown
}[] = []

const models = setupServer(
  http.post(`${MODEL_URL}/embeddings`, async ({ request }) => {
    const body = (await request.json()) as {
      model: string
      input: string[]
      dimensions?: number
      provider?: unknown
    }
    embeddingBodies.push(body)
    // Both stacks use one model; the plane asks for its own dimension.
    const plane = body.dimensions === textEmbeddingConfig.dimensions
    if (!plane && failOldStack)
      return HttpResponse.json(
        { error: { message: "fixture outage" } },
        { status: 500 },
      )
    return HttpResponse.json({
      data: body.input.map((input, index) => ({
        index,
        embedding: plane ? planeVector(input) : embedText(input),
      })),
      usage: { cost: 0.0001 },
    })
  }),
  // Jev keeps each candidate.
  http.post(
    "https://hydrate-model.test/alpha/decisions",
    async ({ request }) => {
      const body = (await request.json()) as {
        questions: Record<string, unknown>
      }
      return HttpResponse.json({
        answers: Object.fromEntries(
          Object.keys(body.questions).map((key) => [
            key,
            { type: "noul", noul: 0.9 },
          ]),
        ),
        usage: { cost: 0.0001 },
      })
    },
  ),
)

let directory: string
let git: Awaited<ReturnType<typeof startGitHttpServer>>
let clickHouse: Awaited<ReturnType<typeof startClickHouse>>
let readerUrl: string
let writerUrl: string
let dataset: Dataset
let imagesSha: string

const hydrate = async (calls: ModelCalls, of: Dataset = dataset) => {
  const restore = calls.install()
  try {
    return await hydrateCorpora({
      dataset: of,
      org,
      databaseUrl: process.env.DATABASE_URL ?? "",
      calls,
      log: () => {},
    })
  } finally {
    restore()
  }
}

describe("the hydrate of the knowledge eval harness", () => {
  beforeAll(async () => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required")
    vi.stubEnv("MODEL_PROVIDER", "openrouter")
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "fixture-only")
    vi.stubEnv("MODEL_PROVIDER_URL", MODEL_URL)
    models.listen({ onUnhandledFrame: "bypass" })
    initDb(process.env.DATABASE_URL)

    directory = mkdtempSync(join(tmpdir(), "knowledge-eval-hydrate-"))
    const repo = join(directory, "context")
    const run = (...args: string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim()
    mkdirSync(join(repo, "docs"), { recursive: true })
    writeFileSync(
      join(repo, "docs", "invoices.md"),
      "# Invoices\n\nThe billing service stores each invoice in Postgres.\n",
    )
    writeFileSync(
      join(repo, "docs", "deploys.md"),
      "# Deploys\n\nA release ships one image to each environment.\n",
    )
    // Out of the root of the corpus: no stack reads it.
    writeFileSync(join(repo, "README.md"), "# Outside\n\nNot in the corpus.\n")
    run("init", "-b", "main")
    run("add", ".")
    run(
      "-c",
      "user.name=Eval",
      "-c",
      "user.email=eval@example.test",
      "commit",
      "-m",
      "Frozen context repo",
    )
    const sha = run("rev-parse", "HEAD")
    execFileSync("git", ["clone", "--quiet", repo, join(directory, "copy")])
    // A copy with an image: the plane reads it with the vision model.
    const images = join(directory, "images")
    execFileSync("git", ["clone", "--quiet", repo, images])
    writeFileSync(
      join(images, "docs", "diagram.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      ),
    )
    execFileSync("git", ["-C", images, "add", "."])
    execFileSync("git", [
      "-C",
      images,
      "-c",
      "user.name=Eval",
      "-c",
      "user.email=eval@example.test",
      "commit",
      "--quiet",
      "-m",
      "An image",
    ])
    imagesSha = execFileSync("git", ["-C", images, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim()
    git = await startGitHttpServer(directory)

    clickHouse = await startClickHouse()
    const url = await clickHouse.freshDatabase()
    await migrateKnowledgeStore(url, {
      reader: "reader-test",
      writer: "writer-test",
    })
    readerUrl = userUrl(url, "ctxpipe_reader", "reader-test")
    writerUrl = userUrl(url, "ctxpipe_writer", "writer-test")

    dataset = datasetSchema.parse({
      version: "test",
      corpora: [
        {
          id: "tiny",
          source: "made up",
          contextRepo: {
            url: `http://127.0.0.1:${git.port}/context`,
            sha,
            root: "docs",
          },
          workspace: "tiny-v0",
        },
      ],
      questions: [
        {
          id: "invoice-store",
          corpus: "tiny",
          category: "lookup",
          split: "dev",
          text: "Where does the billing service store invoices?",
          gold: ["invoices.md"],
          keyFacts: ["Invoices are in Postgres."],
        },
      ],
    })
  }, 240_000)

  afterAll(async () => {
    const orgId = org.id
    await getSystemDb().execute(
      sql`delete from openworkflow.workflow_runs where input->>'orgId' = ${orgId}`,
    )
    await withOrgDbContext(orgId, (db) =>
      db.delete(workspaces).where(eq(workspaces.orgId, orgId)),
    )
    await dropOrgGraph(orgId)
    await getSystemDb().delete(organizations).where(eq(organizations.id, orgId))
    await clickHouse?.stop()
    await git?.stop()
    if (directory) rmSync(directory, { recursive: true, force: true })
    models.close()
    vi.unstubAllEnvs()
  })

  let targets: Targets

  it("refuses a context repo that is not on http or https", async () => {
    const [corpus] = dataset.corpora
    if (!corpus) throw new Error("The dataset has no corpus.")
    await expect(
      hydrate(new ModelCalls(MODEL_URL, 1), {
        ...dataset,
        corpora: [
          {
            ...corpus,
            contextRepo: { ...corpus.contextRepo, url: `file://${directory}` },
          },
        ],
      }),
    ).rejects.toThrow(
      "The context repo of tiny must have an http or https URL.",
    )
  })

  it("refuses a context repo URL that is not in normal form", async () => {
    const [corpus] = dataset.corpora
    if (!corpus) throw new Error("The dataset has no corpus.")
    await expect(
      hydrate(new ModelCalls(MODEL_URL, 1), {
        ...dataset,
        corpora: [
          {
            ...corpus,
            contextRepo: {
              ...corpus.contextRepo,
              url: "https://github.com/example-org/mirrored-context/../../copy",
            },
          },
        ],
      }),
    ).rejects.toThrow(
      "The context repo of tiny must have a URL in normal form (https://github.com/copy), with no . or .. segment.",
    )
  })

  it("stops with exit code 3 when the spend cap stops a call, and writes the spend", async () => {
    vi.stubEnv("CLICKHOUSE_URL", writerUrl)
    const out = join(directory, "capped")
    expect(
      await hydrateCommand({
        dataset,
        org,
        databaseUrl: process.env.DATABASE_URL ?? "",
        out,
        capUsd: 0,
      }),
    ).toBe(3)
    expect(JSON.parse(readFileSync(join(out, "hydrate.json"), "utf8"))).toEqual(
      {
        capUsd: 0,
        spentUsd: 0,
        stopped: true,
        failedDocuments: null,
      },
    )
    expect(embeddingBodies).toEqual([])
  })

  it("stops with exit code 3 when the spend cap stops a vision call", async () => {
    vi.stubEnv("CLICKHOUSE_URL", writerUrl)
    const [corpus] = dataset.corpora
    if (!corpus) throw new Error("The dataset has no corpus.")
    const out = join(directory, "images-capped")
    // The embedding calls fit in the cap, and the vision call of the image
    // (reserved at $0.05) does not.
    expect(
      await hydrateCommand({
        dataset: {
          ...dataset,
          corpora: [
            {
              ...corpus,
              id: "images",
              workspace: "images-v0",
              contextRepo: {
                ...corpus.contextRepo,
                url: corpus.contextRepo.url.replace(/context$/, "images"),
                sha: imagesSha,
              },
            },
          ],
        },
        org,
        databaseUrl: process.env.DATABASE_URL ?? "",
        out,
        capUsd: 0.01,
      }),
    ).toBe(3)
    // The refused call fails the step of the projection, as an outage does.
    expect(
      JSON.parse(readFileSync(join(out, "hydrate.json"), "utf8")),
    ).toMatchObject({ stopped: true, failedDocuments: null })
    expect(() => readFileSync(join(out, "targets.json"))).toThrow()
  })

  it("stops at the first failed step, with its error", async () => {
    // A setup error: the projection cannot sign in to ClickHouse.
    vi.stubEnv("CLICKHOUSE_URL", userUrl(writerUrl, "ctxpipe_writer", "wrong"))
    await expect(hydrate(new ModelCalls(MODEL_URL, 1))).rejects.toThrow(
      new RegExp(
        `^The step project-knowledge-plane of the hydrate of ${workspaceId} failed: .*Authentication failed`,
      ),
    )
    // The projection writes as the writer user, as the worker does.
    vi.stubEnv("CLICKHOUSE_URL", writerUrl)
  })

  it("stops when the old stack records a failed store", async () => {
    vi.stubEnv("CLICKHOUSE_URL", writerUrl)
    // A Workspace of its own, so that the old stack embeds its files again.
    const [corpus] = dataset.corpora
    if (!corpus) throw new Error("The dataset has no corpus.")
    const broken = {
      ...dataset,
      // A copy of the repository: one org binds a repository to one
      // Workspace.
      corpora: [
        {
          ...corpus,
          id: "broken",
          workspace: "broken-v0",
          contextRepo: {
            ...corpus.contextRepo,
            url: corpus.contextRepo.url.replace(/context$/, "copy"),
          },
        },
      ],
    }
    // The hydrate records the failure of the embeddings, and completes.
    failOldStack = true
    try {
      await expect(
        hydrate(new ModelCalls(MODEL_URL, 1), broken),
      ).rejects.toThrow(
        `The old stack has the state failed for its embeddings of ws_knowledge_eval_${suffix}_broken`,
      )
    } finally {
      failOldStack = false
    }
  })

  it("writes the frozen corpus to both stacks, with ZDR on each model call", async () => {
    const calls = new ModelCalls(MODEL_URL, 1, undefined, {
      keepRecords: false,
    })
    const hydrated = await hydrate(calls)
    targets = hydrated.targets
    expect(hydrated.failedDocuments).toEqual({ tiny: 0 })
    expect(targets).toEqual({
      "tiny-v0": { orgId: org.id, orgSlug: org.slug, workspace: "tiny-v0" },
    })
    // Both writers embedded the files of the root, and each client sent the
    // provider block (ADR-070).
    expect(new Set(embeddingBodies.map((body) => body.dimensions))).toEqual(
      new Set([EMBEDDING_DIMENSIONS, textEmbeddingConfig.dimensions]),
    )
    for (const body of embeddingBodies)
      expect(body.provider).toMatchObject({
        data_collection: "deny",
        zdr: true,
      })
    expect(calls.records).toEqual([])
    expect(calls.spentUsd).toBeGreaterThan(0)
  })

  it("finds both stacks current on a second hydrate", async () => {
    const before = embeddingBodies.length
    await hydrate(new ModelCalls(MODEL_URL, 1))
    expect(embeddingBodies.length).toBe(before)
  })

  it("lets run answer the question on both arms", async () => {
    vi.stubEnv("CLICKHOUSE_URL", readerUrl)
    const report = await executeRun({
      dataset,
      targets,
      splits: ["dev"],
      settings: {},
      capUsd: 1,
      now: new Date(),
      out: join(directory, "run"),
      kept: null,
      quietMs: 0,
    })
    expect(report.status).toBe("complete")
    expect(
      report.questions.map(({ arm, metrics }) => ({
        arm,
        recall5: metrics.recall5,
      })),
    ).toEqual([
      { arm: "legacy", recall5: 1 },
      { arm: "plane", recall5: 1 },
    ])
  })

  it("reads a context repo through a credential-free URL rewrite of the environment, and run answers on it", async () => {
    vi.stubEnv("CLICKHOUSE_URL", writerUrl)
    const [corpus] = dataset.corpora
    if (!corpus) throw new Error("The dataset has no corpus.")
    // The URL of the dataset is not served: only the rewrite reaches the
    // repository, a bare copy in a local folder (as the factory gives it).
    execFileSync("git", [
      "clone",
      "--quiet",
      "--bare",
      join(directory, "context"),
      join(directory, "mirrors", "mirrored-context.git"),
    ])
    const mirrored = {
      ...dataset,
      corpora: [
        {
          ...corpus,
          id: "mirrored",
          workspace: "mirrored-v0",
          contextRepo: {
            ...corpus.contextRepo,
            url: "https://github.com/example-org/mirrored-context.git",
          },
        },
      ],
      questions: dataset.questions.map((question) => ({
        ...question,
        corpus: "mirrored",
      })),
    }
    // Git takes each entry; the harness keeps only the rewrite.
    const names = [0, 1, 2].flatMap((index) => [
      `GIT_CONFIG_KEY_${index}`,
      `GIT_CONFIG_VALUE_${index}`,
    ])
    const saved = Object.fromEntries(
      ["GIT_CONFIG_COUNT", ...names].map((name) => [name, process.env[name]]),
    )
    vi.stubEnv("GIT_CONFIG_COUNT", "3")
    // A rewrite for one repo, as the factory gives it.
    vi.stubEnv(
      "GIT_CONFIG_KEY_0",
      `url.${join(directory, "mirrors", "mirrored-context")}.insteadOf`,
    )
    vi.stubEnv(
      "GIT_CONFIG_VALUE_0",
      "https://github.com/example-org/mirrored-context",
    )
    vi.stubEnv("GIT_CONFIG_KEY_1", "http.extraHeader")
    vi.stubEnv("GIT_CONFIG_VALUE_1", "Authorization: Basic b3BlcmF0b3I=")
    // A longer match than the first rewrite: Git would take it if the
    // harness kept it, and read the repository from the server.
    vi.stubEnv(
      "GIT_CONFIG_KEY_2",
      `url.http://127.0.0.1:${git.port}/copy.insteadOf`,
    )
    vi.stubEnv(
      "GIT_CONFIG_VALUE_2",
      "https://github.com/example-org/mirrored-context.git",
    )
    const before = git.requests.length
    try {
      const hydrated = await hydrate(new ModelCalls(MODEL_URL, 1), mirrored)
      vi.stubEnv("CLICKHOUSE_URL", readerUrl)
      const report = await executeRun({
        dataset: mirrored,
        targets: hydrated.targets,
        splits: ["dev"],
        settings: {},
        capUsd: 1,
        now: new Date(),
        out: join(directory, "run-mirrored"),
        kept: null,
        quietMs: 0,
      })
      expect(report.status).toBe("complete")
      expect(
        report.questions.map(({ arm, metrics }) => ({
          arm,
          recall5: metrics.recall5,
        })),
      ).toEqual([
        { arm: "legacy", recall5: 1 },
        { arm: "plane", recall5: 1 },
      ])
    } finally {
      for (const [name, value] of Object.entries(saved)) vi.stubEnv(name, value)
    }
    expect(git.requests.slice(before)).toEqual([])
  })

  it("builds a fixture context repo and reads it through a rewrite to the built folder, with no server (CTX-1754)", async () => {
    vi.stubEnv("CLICKHOUSE_URL", writerUrl)
    const sha = "5fb439aafc680a672c8cd01f39bcec94f8155f42"
    const fixture = {
      id: "fixture",
      source: "made-up Linear mirror",
      // Nothing serves this URL: only the rewrite reaches the repository.
      contextRepo: {
        url: "https://fixtures.invalid/linear-v0-context.git",
        sha,
        root: "",
      },
      workspace: "fixture-v0",
      fixture: "fixtures/linear-v0-context/commits.json",
    }
    const of = { ...dataset, corpora: [fixture], questions: [] }
    const before = git.requests.length
    const hydrated = await hydrate(new ModelCalls(MODEL_URL, 1), of)
    expect(hydrated.targets).toEqual({
      "fixture-v0": {
        orgId: org.id,
        orgSlug: org.slug,
        workspace: "fixture-v0",
      },
    })
    expect(hydrated.failedDocuments).toEqual({ fixture: 0 })
    expect(git.requests.slice(before)).toEqual([])
    // A pin that the files do not give stops the hydrate before any store.
    await expect(
      hydrate(new ModelCalls(MODEL_URL, 1), {
        ...of,
        corpora: [
          {
            ...fixture,
            contextRepo: { ...fixture.contextRepo, sha: "e".repeat(40) },
          },
        ],
      }),
    ).rejects.toThrow(
      `The fixture of fixture gives the SHA ${sha}, and the dataset pins ${"e".repeat(40)}.`,
    )
  })

  it("projects both stacks again when the root changes at the same SHA", async () => {
    vi.stubEnv("CLICKHOUSE_URL", writerUrl)
    const before = embeddingBodies.length
    const [corpus] = dataset.corpora
    if (!corpus) throw new Error("The dataset has no corpus.")
    dataset = {
      ...dataset,
      corpora: [
        { ...corpus, contextRepo: { ...corpus.contextRepo, root: "" } },
      ],
    }
    await hydrate(new ModelCalls(MODEL_URL, 1))
    // The file at the new root went to both writers: the hydrate waited for
    // the projection of the new root.
    const outside = embeddingBodies
      .slice(before)
      .filter((body) => body.input.some((text) => text.includes("Outside")))
      .map((body) => body.dimensions)
    expect(new Set(outside)).toEqual(
      new Set([EMBEDDING_DIMENSIONS, textEmbeddingConfig.dimensions]),
    )
  })
})
