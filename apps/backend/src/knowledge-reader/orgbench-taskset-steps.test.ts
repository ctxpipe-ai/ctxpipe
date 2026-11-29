import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { HttpResponse, http } from "msw"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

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

useMswServer(
  http.post(`${BASE}/chat/completions`, async ({ request }) => {
    const body = (await request.json()) as {
      model: string
      messages: { content: string }[]
    }
    const content = body.messages[0]?.content ?? ""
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
      kind: ref.startsWith("chat/") ? "chat" : "code",
      url: ref.startsWith("chat/")
        ? "https://chat.zulip.org/#narrow/channel/9/near/1"
        : `https://github.com/zulip/zulip/blob/x/${ref.split(":")[1]}`,
      text: "Evidence text.",
    })),
    gold,
    task: `The task text of ${id}.`,
    claims: family === "T3" ? ["Drafts stay on the server."] : [],
    reference: family === "T3" ? "They stay on the server." : "",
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
    ])
    expect(labeled.tasks.map((item) => item.id)).toEqual([
      "chat-record",
      "doc-page",
      "control",
    ])
  })
})

describe("the memorization probe", () => {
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
