import { execFileSync } from "node:child_process"
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { HttpResponse, http } from "msw"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  anthropicAnswer,
  openRouterAnswer,
} from "../../../../packages/orgbench/src/model-host.fixture.ts"
import { RUNNER } from "../../../../packages/orgbench/src/twin.ts"
import { orgbenchTasks } from "../../evals/bench/taskset.js"
import { openRouterRoute, useMswServer } from "../../test/msw.js"

/*
 * The label and probe steps of the OrgBench task set (CTX-1664, v2 rules)
 * through the CLI, with a small context repo in real git and a fake
 * OpenRouter (msw) for the judge panel and the probe.
 */

const BASE = "https://openrouter.example.test/api/v1"
/** What the fake probe answers, by the task text. */
const probeAnswers = new Map<string, string>()
/** The gold records of a T5 task that the fake panel calls idle, by the task text. */
const idleRecords = new Map<string, string[]>()

const server = useMswServer(
  http.post(`${BASE}/chat/completions`, async ({ request }) => {
    const body = (await request.json()) as {
      model: string
      messages: { content: string }[]
    }
    const content = body.messages[0]?.content ?? ""
    // The claims rubric: the answer supports the claim when it states the
    // reference of the fake task.
    if (content.includes("with a claims rubric")) {
      const answer = content.split("Answer: ")[1] ?? ""
      return HttpResponse.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                claims: [
                  {
                    claim: 1,
                    support: answer.includes("They stay on the server")
                      ? "full"
                      : "none",
                  },
                ],
              }),
            },
          },
        ],
        ...openRouterRoute(body.model, { cost: 0.001 }),
      })
    }
    const reply = content.includes("from memory alone")
      ? {
          answer:
            [...probeAnswers].find(([text]) => content.includes(text))?.[1] ??
            "",
        }
      : {
          goldSupported: true,
          answerableAtT: true,
          leakFree: true,
          noPerson: true,
          ...(content.includes("idleRecords")
            ? {
                idleRecords:
                  [...idleRecords].find(([text]) =>
                    content.includes(text),
                  )?.[1] ?? [],
              }
            : {}),
        }
    return HttpResponse.json({
      choices: [{ message: { content: JSON.stringify(reply) } }],
      ...openRouterRoute(body.model, { cost: 0.001 }),
    })
  }),
)

let dir: string
let context: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "orgbench-steps-"))
  context = join(dir, "context")
  mkdirSync(join(context, "chat", "zulip", "9"), { recursive: true })
  writeFileSync(
    join(context, "chat", "zulip", "9", "1.md"),
    "---\ntype: topic\nurl: https://chat.zulip.org/#narrow/channel/9/near/1\ntopic: drafts\n---\n\nWe decided to keep drafts on the server.\n",
  )
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", context, ...args], {
      env: {
        PATH: process.env.PATH,
        GIT_AUTHOR_NAME: "test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    })
  git("init", "-q", "-b", "main")
  git("add", ".")
  git("commit", "-q", "-m", "Corpus")
  vi.stubEnv("MODEL_PROVIDER", "openrouter")
  vi.stubEnv("MODEL_PROVIDER_URL", BASE)
  vi.stubEnv("MODEL_PROVIDER_API_KEY", "fixture-only")
  vi.stubEnv("MODEL_PROVIDER_ALLOWLIST", "azure")
})

afterEach(() => {
  vi.unstubAllEnvs()
  probeAnswers.clear()
  idleRecords.clear()
})

/** A drafted task of `family`, from a post-T event of zulip/zulip. */
function task(
  id: string,
  family: string,
  goldContext: string[],
  gold: Record<string, unknown> = {},
) {
  return {
    id,
    family,
    baseTime: "2026-09-01T00:00:00Z",
    events: [`https://github.com/zulip/zulip/issues/${id.length}`],
    titles: [],
    text: "The text after T.",
    evidence: goldContext.map((ref) => ({
      ref,
      kind: ref.startsWith("chat/")
        ? "chat"
        : ref.startsWith("github/")
          ? (ref.split("/")[1] ?? "issues")
          : "code",
      url: ref.startsWith("chat/")
        ? "https://chat.zulip.org/#narrow/channel/9/near/1"
        : ref.startsWith("github/")
          ? `https://github.com/zulip/zulip/issues/${ref.length}`
          : `https://github.com/zulip/zulip/blob/x/${ref.split(":")[1]}`,
      text: "Evidence text.",
    })),
    gold,
    task: `The task text of ${id}.`,
    claims: ["T3", "T5"].includes(family) ? ["Drafts stay on the server."] : [],
    reference: ["T3", "T5"].includes(family) ? "They stay on the server." : "",
    goldContext,
    nearby: [],
    lexicalHook: false,
  }
}

const step = (file: string) =>
  JSON.parse(readFileSync(join(dir, file), "utf8")) as {
    tasks: { id: string; probe?: { recall: number } }[]
    dropped: { id: string; filter: string }[]
  }

describe("the org rule of the label step", () => {
  it("drops a task whose gold is only the code of its own repository, and keeps one with a chat topic or a doc page", async () => {
    const draft = join(dir, "draft.json")
    writeFileSync(
      draft,
      JSON.stringify({
        tasks: [
          task("local-code", "T3", ["zulip/zulip:zerver/models/drafts.py"]),
          task("chat-record", "T3", ["chat/zulip/9/1.md"]),
          task("doc-page", "T1", ["zulip/zulip:docs/subsystems/drafts.md"], {
            files: ["zulip/zulip:web/src/drafts.ts"],
          }),
          task("control", "T12", [], {
            files: ["zulip/zulip:web/src/drafts.ts"],
          }),
          // T8a: the gold files must lie in a repository other than the
          // repository of the task text.
          task("impact-one-repo", "T8a", [], {
            files: ["zulip/zulip:zerver/lib/events.py"],
            repos: ["zulip"],
          }),
          task("impact-two-repos", "T8a", [], {
            files: [
              "zulip/zulip:zerver/lib/events.py",
              "zulip/zulip-flutter:lib/api/model/events.dart",
            ],
            repos: ["zulip", "zulip-flutter"],
          }),
        ],
        dropped: [],
        spentUsd: {},
      }),
    )
    await expect(
      orgbenchTasks([
        "label",
        "--draft",
        draft,
        "--context",
        context,
        "--out",
        join(dir, "labeled.json"),
      ]),
    ).resolves.toBe(0)
    const labeled = step("labeled.json")
    expect(labeled.dropped).toEqual([
      expect.objectContaining({ id: "local-code", filter: "org-rule" }),
      expect.objectContaining({ id: "impact-one-repo", filter: "org-rule" }),
    ])
    expect(labeled.tasks.map((item) => item.id)).toEqual([
      "chat-record",
      "doc-page",
      "control",
      "impact-two-repos",
    ])
  })
})

describe("a step with a direct Anthropic key (the org of a user, CTX-2118)", () => {
  it("sends the Claude votes to Anthropic, the other votes to OpenRouter, and counts the cost of both in its cap", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "direct-key")
    // A stand-in for the Kingfisher binary of the package: it finds no secret.
    const scrubber = join(dir, "kingfisher")
    writeFileSync(scrubber, "#!/bin/sh\ncat >/dev/null\n", { mode: 0o755 })
    vi.stubEnv("ORGBENCH_SCRUBBER", scrubber)
    const keys: (string | null)[] = []
    const models: string[] = []
    const vote = JSON.stringify({
      goldSupported: true,
      answerableAtT: true,
      leakFree: true,
      noPerson: true,
    })
    server.use(
      http.post(
        "https://openrouter.ai/api/v1/chat/completions",
        async ({ request }) => {
          models.push(((await request.json()) as { model: string }).model)
          return openRouterAnswer(vote, { usage: { cost: 0.001 } })
        },
      ),
      http.post("https://api.anthropic.com/v1/messages", ({ request }) => {
        keys.push(request.headers.get("x-api-key"))
        return anthropicAnswer(vote)
      }),
    )
    const draft = join(dir, "draft.json")
    writeFileSync(
      draft,
      JSON.stringify({
        tasks: [task("chat-record", "T3", ["chat/zulip/9/1.md"])],
        dropped: [],
        spentUsd: {},
      }),
    )
    const label = (capUsd: string) =>
      orgbenchTasks([
        "label",
        "--draft",
        draft,
        "--context",
        context,
        "--out",
        join(dir, "labeled.json"),
        "--cap-usd",
        capUsd,
      ])
    await expect(label("1")).resolves.toBe(0)
    expect(keys).toEqual(["direct-key"])
    expect(models).toEqual(["openai/gpt-6.1-terra", "google/gemini-3.8-flash"])
    const { tasks, spentUsd } = JSON.parse(
      readFileSync(join(dir, "labeled.json"), "utf8"),
    ) as { tasks: unknown[]; spentUsd: { label: number } }
    expect(tasks).toHaveLength(1)
    // Two OpenRouter votes at $0.001, and the tokens of the Claude vote.
    expect(spentUsd.label).toBeGreaterThan(0.002)
    // No room for the reserve of one call: the step stops.
    await expect(label("0.1")).resolves.toBe(3)
    expect(keys).toHaveLength(1)
  })
})

describe("the decision trail question of the label step (T5)", () => {
  it("drops each gold record that adds no claim, and makes a trail of one source kind a T3 task", async () => {
    const draft = join(dir, "draft.json")
    const trail = [
      "chat/zulip/9/1.md",
      "github/issues/zulip/zulip/7.md",
      "github/pulls/zulip/zulip/8--1.md",
    ]
    writeFileSync(
      draft,
      JSON.stringify({
        tasks: [
          task("keeps-two-kinds", "T5", trail),
          task("one-kind-left", "T5", trail),
        ],
        dropped: [],
        spentUsd: {},
      }),
    )
    idleRecords.set("The task text of keeps-two-kinds.", [trail[2] ?? ""])
    idleRecords.set("The task text of one-kind-left.", [
      trail[1] ?? "",
      trail[2] ?? "",
    ])
    await expect(
      orgbenchTasks([
        "label",
        "--draft",
        draft,
        "--context",
        context,
        "--out",
        join(dir, "labeled.json"),
      ]),
    ).resolves.toBe(0)
    const labeled = JSON.parse(
      readFileSync(join(dir, "labeled.json"), "utf8"),
    ) as {
      tasks: {
        id: string
        family: string
        goldContext: string[]
        idleRecords?: string[]
      }[]
    }
    expect(
      labeled.tasks.map(({ id, family, goldContext, idleRecords }) => ({
        id,
        family,
        goldContext,
        idleRecords,
      })),
    ).toEqual([
      {
        id: "keeps-two-kinds",
        family: "T5",
        goldContext: trail.slice(0, 2),
        idleRecords: [trail[2]],
      },
      {
        id: "one-kind-left",
        family: "T3",
        goldContext: trail.slice(0, 1),
        idleRecords: trail.slice(1),
      },
    ])
  })
})

describe("the memorization probe", () => {
  it("scores the gold files of a T8a task, not its repositories (CTX-1665)", async () => {
    const files = [
      "zulip/zulip:zerver/lib/events.py",
      "zulip/zulip:zerver/openapi/zulip.yaml",
      "zulip/zulip-flutter:lib/api/model/events.dart",
      "zulip/zulip-flutter:lib/model/store.dart",
    ]
    const labeled = join(dir, "labeled.json")
    writeFileSync(
      labeled,
      JSON.stringify({
        tasks: [
          task("repos-only", "T8a", files, {
            files,
            repos: ["zulip", "zulip-flutter"],
          }),
          task("one-file", "T8a", files, {
            files,
            repos: ["zulip", "zulip-flutter"],
          }),
        ],
        dropped: [],
        spentUsd: {},
      }),
    )
    // The old gold of T8a was the repositories: an answer of the obvious
    // pair named all of it.
    probeAnswers.set(
      "The task text of repos-only.",
      "The server and the Flutter app change.\n\n## Files\n\nzulip\nzulip-flutter",
    )
    probeAnswers.set(
      "The task text of one-file.",
      "## Files\n\nzulip-flutter:lib/api/model/events.dart\nzulip:zerver/lib/other.py",
    )
    await expect(
      orgbenchTasks([
        "probe",
        "--labeled",
        labeled,
        "--out",
        join(dir, "probed.json"),
      ]),
    ).resolves.toBe(0)
    expect(
      step("probed.json").tasks.map((item) => [
        item.id,
        item.probe?.recall.toFixed(2),
      ]),
    ).toEqual([
      ["repos-only", "0.00"],
      ["one-file", "0.25"],
    ])
  })

  it("drops a task at a recall of 0.5 or more, and keeps a lower recall with its tag", async () => {
    const files = [
      "zulip/zulip:web/src/drafts.ts",
      "zulip/zulip:web/src/compose.ts",
      "zulip/zulip:zerver/views/drafts.py",
    ]
    const labeled = join(dir, "labeled.json")
    writeFileSync(
      labeled,
      JSON.stringify({
        tasks: [
          task("one-of-three", "T1", ["chat/zulip/9/1.md"], { files }),
          task("two-of-three", "T1", ["chat/zulip/9/1.md"], { files }),
          task("none", "T1", ["chat/zulip/9/1.md"], { files }),
        ],
        dropped: [],
        spentUsd: {},
      }),
    )
    probeAnswers.set(
      "The task text of one-of-three.",
      "## Files\n\nzulip:web/src/drafts.ts\nzulip:web/src/other.ts",
    )
    // A file name in the prose names the file too.
    probeAnswers.set(
      "The task text of two-of-three.",
      "Look at drafts.ts and compose.ts.\n\n## Files\n\nzulip:web/src/drafts.ts",
    )
    probeAnswers.set(
      "The task text of none.",
      "## Files\n\nzulip:web/src/other.ts",
    )
    await expect(
      orgbenchTasks([
        "probe",
        "--labeled",
        labeled,
        "--out",
        join(dir, "probed.json"),
      ]),
    ).resolves.toBe(0)
    const probed = step("probed.json")
    expect(probed.dropped).toEqual([
      expect.objectContaining({ id: "two-of-three", filter: "probe" }),
    ])
    expect(
      probed.tasks.map((item) => [item.id, item.probe?.recall.toFixed(2)]),
    ).toEqual([
      ["one-of-three", "0.33"],
      ["none", "0.00"],
    ])
  })
})

/**
 * An earlier set for --base: a manifest with one public task (event
 * …/issues/2), and a sealed folder with one sealed task (event …/issues/16)
 * and the list of its drops.
 */
function earlierSet() {
  const sealed = join(dir, "sealed")
  mkdirSync(join(sealed, "zulip-sealed-000000000000"), { recursive: true })
  writeFileSync(join(sealed, "salt.txt"), "fixture-salt")
  writeFileSync(
    join(sealed, "zulip-sealed-000000000000", "task.toml"),
    '[metadata]\nevents = ["https://github.com/zulip/zulip/issues/16"]\n',
  )
  writeFileSync(
    join(sealed, "dropped.json"),
    JSON.stringify([{ id: "old", filter: "probe", reason: "earlier" }]),
  )
  const base = join(dir, "base.json")
  writeFileSync(
    base,
    JSON.stringify({
      tasks: [
        {
          id: "zulip-t3-zulip-2",
          path: "zulip-t3-zulip-2",
          family: "T3",
          split: "dev",
          events: ["https://github.com/zulip/zulip/issues/2"],
        },
      ],
      spentUsd: { draft: 1, total: 1 },
      dropped: { probe: 1 },
    }),
  )
  return { sealed, base }
}

describe("a draft that adds to an earlier set", () => {
  it("drops each candidate of the event of a public or a sealed task, with no model call", async () => {
    const candidates = join(dir, "candidates.json")
    const candidate = (id: string, event: number) => ({
      id,
      family: "T5",
      baseTime: "2026-09-01T00:00:00Z",
      events: [`https://github.com/zulip/zulip/issues/${event}`],
      titles: [],
      text: "The text after T.",
      evidence: [],
      gold: {},
    })
    writeFileSync(
      candidates,
      JSON.stringify({
        candidates: [candidate("public", 2), candidate("sealed", 16)],
      }),
    )
    const { sealed, base } = earlierSet()
    await expect(
      orgbenchTasks([
        "draft",
        "--candidates",
        candidates,
        "--context",
        context,
        "--base",
        base,
        "--sealed",
        sealed,
        "--out",
        join(dir, "draft.json"),
      ]),
    ).resolves.toBe(0)
    const drafted = step("draft.json")
    expect(drafted.tasks).toEqual([])
    expect(drafted.dropped).toEqual([
      expect.objectContaining({ id: "public", filter: "event" }),
      expect.objectContaining({ id: "sealed", filter: "event" }),
    ])
  })
})

describe("the progress file of a draft", () => {
  it("gives a rerun only the rest of its cap, and refuses the progress of other inputs", async () => {
    const candidates = join(dir, "candidates.json")
    const candidate = (id: string) => ({
      id,
      family: "T5",
      baseTime: "2026-09-01T00:00:00Z",
      events: [`https://github.com/zulip/zulip/issues/${id.length}`],
      titles: [],
      text: "The text after T.",
      evidence: [],
      gold: {},
    })
    writeFileSync(candidates, JSON.stringify({ candidates: [candidate("c")] }))
    const out = join(dir, "draft.json")
    const draft = (capUsd: string) =>
      orgbenchTasks([
        "draft",
        "--candidates",
        candidates,
        "--context",
        context,
        "--out",
        out,
        "--cap-usd",
        capUsd,
      ])
    // A cap of 0 stops at the first call: the progress file keeps its inputs.
    await expect(draft("0")).resolves.toBe(3)
    // An earlier run spent $0.50 on a candidate, and then a crash tore the
    // line of the next one.
    appendFileSync(
      `${out}.progress.jsonl`,
      `${JSON.stringify({ id: "earlier", tasks: [], dropped: [{ id: "earlier", filter: "draft", reason: "no draft" }], spentUsd: 0.5 })}\n{"id":"torn","tas`,
    )
    await expect(draft("0.5")).resolves.toBe(3)
    const resumed = JSON.parse(readFileSync(out, "utf8")) as {
      dropped: { id: string }[]
      spentUsd: { draft: number }
    }
    expect(resumed.dropped.map((item) => item.id)).toEqual(["earlier"])
    expect(resumed.spentUsd.draft).toBe(0.5)
    writeFileSync(
      candidates,
      JSON.stringify({ candidates: [candidate("c"), candidate("other")] }),
    )
    await expect(draft("1")).resolves.toBe(2)
  })
})

describe("the build that adds tasks to a set", () => {
  it("moves a dev task of the review to the holdout, and keeps the earlier set", async () => {
    const files = ["zulip/zulip:web/src/drafts.ts"]
    const siblings = ["zulip/zulip:web/src/a.ts", "zulip/zulip:web/src/b.ts"]
    const probed = join(dir, "probed.json")
    writeFileSync(
      probed,
      JSON.stringify({
        tasks: [
          task("zulip-t1-zulip-40509", "T1", ["chat/zulip/9/1.md"], {
            files,
            siblings,
          }),
        ],
        dropped: [],
        spentUsd: { draft: 0.5 },
      }),
    )
    const { sealed, base } = earlierSet()
    const out = join(dir, "tasks")
    await expect(
      orgbenchTasks([
        "build",
        "--probed",
        probed,
        "--context",
        context,
        "--out",
        out,
        "--sealed",
        sealed,
        "--base",
        base,
      ]),
    ).resolves.toBe(0)
    const manifest = JSON.parse(
      readFileSync(join(out, "dataset.json"), "utf8"),
    ) as {
      tasks: { id: string; split: string }[]
      spentUsd: Record<string, number>
      counts: { split: Record<string, number> }
      dropped: Record<string, number>
    }
    expect(manifest.tasks.map(({ id, split }) => [id, split])).toEqual([
      ["zulip-t3-zulip-2", "dev"],
      ["zulip-t1-zulip-40509", "holdout"],
    ])
    expect(manifest.counts.split).toEqual({ dev: 1, holdout: 1 })
    expect(manifest.dropped).toEqual({ probe: 1 })
    expect(manifest.spentUsd).toMatchObject({ draft: 1.5, total: 1.5 })
    expect(
      readFileSync(join(out, "zulip-t1-zulip-40509", "task.toml"), "utf8"),
    ).toContain('split = "holdout"')
    expect(
      JSON.parse(readFileSync(join(sealed, "dropped.json"), "utf8")),
    ).toEqual([expect.objectContaining({ id: "old", filter: "probe" })])
  })
})

describe("the build of T5 trails", () => {
  it("gives a trail with no gold repository the repository of its event, and puts the trails that share two gold records in dev", async () => {
    // Two chat records: no repository in the gold. Six trails share them,
    // so the hash split alone would put some in the holdout and the sealed set.
    const shared = ["chat/zulip/9/1.md", "chat/zulip/9/2.md"]
    const trail = (n: number, event: string) => ({
      ...task(`zulip-t5-zulip-${n}`, "T5", shared),
      evidence: shared.map((ref, index) => ({
        ref,
        kind: "chat",
        url: `https://chat.zulip.org/#narrow/channel/9/near/${index + 1}`,
        text: "Evidence text.",
      })),
      events: [event],
    })
    const probed = join(dir, "probed.json")
    writeFileSync(
      probed,
      JSON.stringify({
        tasks: [
          trail(101, "https://github.com/zulip/zulip-flutter/pull/5"),
          trail(102, "https://chat.zulip.org/#narrow/channel/9/near/1"),
          trail(103, "https://github.com/zulip/zulip/issues/7"),
          trail(104, "https://github.com/zulip/zulip/issues/8"),
          trail(105, "https://github.com/zulip/zulip/issues/9"),
          trail(106, "https://github.com/zulip/zulip/issues/10"),
          // The drafter names no gold repository (`repos: []`), but a gold
          // pull request is in another repository: that one is checked out.
          {
            ...task(
              "zulip-t5-zulip-107",
              "T5",
              [...shared, "github/pulls/zulip/zulip-flutter/9--1.md"],
              { repos: [] },
            ),
            evidence: [
              ...trail(107, "").evidence,
              {
                ref: "github/pulls/zulip/zulip-flutter/9--1.md",
                kind: "pulls",
                url: "https://github.com/zulip/zulip-flutter/pull/9",
                text: "Evidence text.",
              },
            ],
            events: ["https://github.com/zulip/zulip/issues/11"],
          },
        ],
        dropped: [],
        spentUsd: {},
      }),
    )
    const out = join(dir, "tasks")
    await expect(
      orgbenchTasks([
        "build",
        "--probed",
        probed,
        "--context",
        context,
        "--out",
        out,
        "--sealed",
        join(dir, "sealed"),
      ]),
    ).resolves.toBe(0)
    const manifest = JSON.parse(
      readFileSync(join(out, "dataset.json"), "utf8"),
    ) as { tasks: { id: string; split: string; repos: string[] }[] }
    expect(manifest.tasks.map(({ split }) => split)).toEqual(
      Array(7).fill("dev"),
    )
    expect(
      Object.fromEntries(manifest.tasks.map(({ id, repos }) => [id, repos])),
    ).toMatchObject({
      "zulip-t5-zulip-101": ["zulip/zulip-flutter"],
      "zulip-t5-zulip-102": ["zulip/zulip"],
      "zulip-t5-zulip-103": ["zulip/zulip"],
      "zulip-t5-zulip-107": ["zulip/zulip-flutter"],
    })
  })
})

describe("the decision trail of the miner (T5)", () => {
  /** A file of the frozen context repo: front matter and a body. */
  const doc = (path: string, head: string, body: string) => {
    mkdirSync(join(dir, "trail", path, ".."), { recursive: true })
    writeFileSync(join(dir, "trail", path), `---\n${head}\n---\n\n${body}\n`)
  }

  it("follows one more link hop from the records of the anchor, chat topic mentions too, and not the contributor guidelines", () => {
    const topic = (id: string, name: string) =>
      `type: topic\nchannel: backend\nchannelId: "3"\ntopic: ${name}\nurl: https://chat.zulip.org/#narrow/channel/3/near/${id}`
    doc(
      "github/issues/zulip/zulip/100.md",
      "type: issue\nrepository: zulip/zulip",
      "The fix of #101 broke this; see #**backend > Remove SQLAlchemy** and zulip/zulip-terminal#7. Read https://zulip.readthedocs.io/en/latest/contributing/contributing.html first.",
    )
    doc(
      "github/pulls/zulip/zulip/101--55.md",
      "type: pull_request\nrepository: zulip/zulip",
      "The rewrite.",
    )
    doc(
      "github/issues/zulip/zulip-terminal/7.md",
      "type: issue\nrepository: zulip/zulip-terminal",
      "A terminal bug.",
    )
    // The third hop (issue 102) is out of the trail.
    doc("chat/zulip/3/1.md", topic("1", "Remove SQLAlchemy"), "See #102.")
    doc("github/issues/zulip/zulip/102.md", "type: issue", "Far away.")
    const script = [
      "import json, sys",
      "from pathlib import Path",
      "from mine_zulip import Corpus, decision_trail, source_kind",
      "class Trees:",
      "    def get(self, path, paginate=False):",
      "        files = ['docs/contributing/contributing.md']",
      "        return {'tree': [{'path': f, 'type': 'blob'} for f in files]} if '/git/trees/' in path else {}",
      "corpus = Corpus(Path(sys.argv[1]), Trees())",
      "trail = decision_trail(corpus, ['github/issues/zulip/zulip/100.md'])",
      "print(json.dumps({'trail': trail, 'kinds': sorted({source_kind(ref) for ref in trail})}))",
    ].join("\n")
    const out = JSON.parse(
      execFileSync("python3", ["-c", script, join(dir, "trail")], {
        cwd: RUNNER,
        encoding: "utf8",
      }),
    ) as { trail: string[]; kinds: string[] }
    expect(out.trail).toEqual([
      "github/issues/zulip/zulip/100.md",
      "chat/zulip/3/1.md",
      "github/issues/zulip/zulip-terminal/7.md",
      "github/pulls/zulip/zulip/101--55.md",
    ])
    expect(out.kinds).toEqual(["chat", "issues", "pulls"])
  })
})

describe("the impact groups of the miner (T8a)", () => {
  it("joins the changes of two repositories by a link, a closed issue or a feature level, and keeps no group of one repository", () => {
    const script = [
      "import json",
      "from mine_zulip import added_levels, impact_groups",
      "nodes = {",
      // A client issue names the feature level that a server change adds,
      // and a client pull request closes it.
      "    ('zulip/zulip-flutter', 10): {'text': 'The server sends a new flag, new in FL 510.'},",
      "    ('zulip/zulip-flutter', 11): {'text': 'api: Read the flag.\\n\\nFixes: #10', 'change': True, 'closes': [10]},",
      "    ('zulip/zulip', 500): {'text': 'api: Add the flag.', 'change': True, 'added': added_levels([",
      "        {'filename': 'api_docs/changelog.md', 'patch': '@@ -20,0 +20,3 @@\\n+**Feature level 510**\\n+\\n+* A flag.'},",
      "    ])},",
      // A follow-up names the upstream change with a short reference.
      "    ('zulip/docker-zulip', 7): {'text': 'Follow zulip/zulip#600 in the image.', 'change': True},",
      "    ('zulip/zulip', 600): {'text': 'Add a setting.', 'change': True},",
      // One repository only, also with a short reference of its own repository.
      "    ('zulip/zulip', 700): {'text': 'Fixes zulip#701.', 'change': True, 'closes': [701]},",
      "    ('zulip/zulip', 701): {'text': 'A bug.'},",
      // A client change links a server issue, and a server change closes it.
      "    ('zulip/python-zulip-api', 3): {'text': 'Needs https://github.com/zulip/zulip/issues/901', 'change': True},",
      "    ('zulip/zulip', 901): {'text': 'An API change.'},",
      "    ('zulip/zulip', 902): {'text': 'Fixes #901.', 'change': True, 'closes': [901]},",
      // A feature level that no change after T adds joins nothing.
      "    ('zulip/zulip-terminal', 8): {'text': 'Use the type of FL 174.', 'change': True},",
      // A link to a server issue that no change closes.
      "    ('zulip/zulip-desktop', 9): {'text': 'See https://github.com/zulip/zulip/issues/801', 'change': True},",
      "    ('zulip/zulip', 801): {'text': 'An open issue.'},",
      "}",
      "print(json.dumps(impact_groups(nodes)))",
    ].join("\n")
    const groups = JSON.parse(
      execFileSync("python3", ["-c", script], {
        cwd: RUNNER,
        encoding: "utf8",
      }),
    ) as [string, number][][]
    expect(groups).toEqual([
      [
        ["zulip/docker-zulip", 7],
        ["zulip/zulip", 600],
      ],
      [
        ["zulip/python-zulip-api", 3],
        ["zulip/zulip", 901],
        ["zulip/zulip", 902],
      ],
      [
        ["zulip/zulip", 500],
        ["zulip/zulip-flutter", 10],
        ["zulip/zulip-flutter", 11],
      ],
    ])
  })
})
