import { execFileSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { HttpResponse, http } from "msw"
import { describe, expect, it, vi } from "vitest"

import { goldFile, judgeClaims, loadTwin } from "../../evals/bench/taskset.js"
import { openRouterRoute, useMswServer } from "../../test/msw.js"

/*
 * The task set of the OrgBench Zulip twin (CTX-1664): the committed task
 * folders and their manifest, the verifier (`evals/bench/grade.py`, run with
 * python3 as the container runs it), and the claims rubric of the judge
 * panel against a fake OpenRouter (msw).
 */

const BENCH = new URL("../../evals/bench/", import.meta.url).pathname
/** The committed task sets: v1 (frozen) and v2. */
const TWINS = ["zulip-v1", "zulip-v2"]
type Manifest = {
  tasks: Array<
    | { id: string; family: string; split: "sealed"; sha256: string }
    | {
        id: string
        family: string
        split: "dev" | "holdout"
        path: string
        triad: { null: number; gold: number; dump: number }
      }
  >
}
const manifestOf = (twin: string) =>
  JSON.parse(
    readFileSync(join(BENCH, "tasks", twin, "dataset.json"), "utf8"),
  ) as Manifest
const publishedOf = (twin: string) =>
  manifestOf(twin).tasks.flatMap((task) =>
    task.split === "sealed" ? [] : [task],
  )

const scratch = mkdtempSync(join(tmpdir(), "orgbench-test-"))
/** The result of grade.py for `answer`, as the host gets it. */
function grade(gold: unknown, answer: string) {
  const goldFile = join(scratch, "gold.json")
  const answerFile = join(scratch, "answer.md")
  writeFileSync(goldFile, JSON.stringify(gold))
  writeFileSync(answerFile, answer)
  return JSON.parse(
    execFileSync(
      "python3",
      [join(BENCH, "grade.py"), goldFile, "--answer", answerFile],
      {
        encoding: "utf8",
      },
    ),
  ) as {
    reward: number
    citation?: number
    needsPanel?: boolean
    predicted?: string[]
    cited?: string[]
  }
}

const REPOS = ["zulip", "zulip-flutter", "zulip-terminal"]
const zulip = await loadTwin("zulip-v2")
const flink = await loadTwin("flink-v1")
/** A mail thread of the Flink twin in the Slack shape (made-up ids). */
const THREAD = {
  path: "slack/channels/flink-dev--C538F125044/threads/2025/03/1740790771.000000/thread.md",
  key: "C538F125044/1740790771.000000",
  root: "abc123def456ghi789jkl012mno345pq",
  reply: "zyx987wvu654tsr321qpo098nml765kj",
}
// The refs map of the Flink twin (store-to-context.ts --refs), in a home
// folder of the test: the root of the thread first, then its reply.
const home = mkdtempSync(join(tmpdir(), "orgbench-home-"))
mkdirSync(join(home, ".cache/ctxpipe-bench/flink"), { recursive: true })
writeFileSync(
  join(home, ".cache/ctxpipe-bench/flink/refs.json"),
  JSON.stringify({
    [`mail:dev@flink.apache.org/${THREAD.root}`]: THREAD.path,
    [`mail:dev@flink.apache.org/${THREAD.reply}`]: THREAD.path,
  }),
)
// The twin reads its refs map on first use, from the home folder.
vi.stubEnv("HOME", home)
flink.threadIds(THREAD.key)
vi.unstubAllEnvs()

describe("the verifier of an OrgBench task", () => {
  const files = {
    grader: "file-set-f1",
    repos: REPOS,
    items: ["zulip:web/src/drafts.ts", "zulip-flutter:lib/model/katex.dart"],
  }

  it("reads the files of the list section in each form that an arm writes", () => {
    const answer = [
      "The drafts module saves the draft, see web/src/compose.ts too.",
      "",
      "## Files",
      "- `/app/org/repos/zulip/web/src/drafts.ts`",
      "- https://github.com/zulip/zulip-flutter/blob/92ebd6d/lib/model/katex.dart",
    ].join("\n")
    // The prose before the section does not count: two of two, F1 1.
    expect(grade(files, answer).reward).toBe(1)
    expect(
      grade(files, "## Files\nzulip:web/src/drafts.ts\n").reward,
    ).toBeCloseTo(2 / 3, 3)
  })

  it("gives a file of another repository no match", () => {
    expect(
      grade(files, "## Files\nzulip-terminal:web/src/drafts.ts\n").reward,
    ).toBe(0)
  })

  it("reads a path that starts with the repository name", () => {
    // An ORACLE run on Haiku wrote the folder of the corpus as the repository.
    const one = { ...files, items: ["zulip:web/src/drafts.ts"] }
    expect(grade(one, "## Files\nzulip/web:src/drafts.ts\n").reward).toBe(1)
    expect(grade(one, "## Files\n- zulip/web/src/drafts.ts\n").reward).toBe(1)
    // An ORACLE run of v2 wrote the first folder as the repository.
    expect(grade(one, "## Files\nweb:src/drafts.ts\n").reward).toBe(1)
    expect(grade(one, "## Files\nother:src/drafts.ts\n").reward).toBe(0)
    // A Markdown link with a line anchor names the file.
    expect(
      grade(
        one,
        "## Files\n- [drafts](https://github.com/zulip/zulip/blob/c803cca/web/src/drafts.ts#L42)\n",
      ).reward,
    ).toBe(1)
    // A name with no repository is one prediction, also when it matches the
    // gold of two repositories.
    const readmes = {
      ...files,
      items: ["zulip:README.md", "zulip-flutter:README.md"],
    }
    expect(grade(readmes, "## Files\nREADME.md\n").reward).toBeCloseTo(2 / 3, 3)
    // A file with no extension in the list section.
    const plain = { ...files, items: ["zulip:docs/THIRDPARTY"] }
    expect(grade(plain, "## Files\n- `zulip:docs/THIRDPARTY`\n").reward).toBe(1)
  })

  it("ignores a file that a tool generates, as the gold does", () => {
    // The gold has no generated file (GENERATED of grade.py), so a lock file
    // or a locale file in the answer costs no precision.
    const answer = [
      "## Files",
      "- zulip:web/src/drafts.ts",
      "- zulip-flutter:lib/model/katex.dart",
      "- pnpm-lock.yaml",
      "- zulip:locale/de/LC_MESSAGES/django.po",
      "- zulip-flutter:pubspec.lock",
    ].join("\n")
    const result = grade(files, answer)
    expect(result.reward).toBe(1)
    expect(result.predicted).toEqual([
      "zulip-flutter:lib/model/katex.dart",
      "zulip:web/src/drafts.ts",
    ])
  })

  it("scores a guideline set", () => {
    const rules = {
      grader: "rule-set-f1",
      repos: REPOS,
      items: ["docs/contributing/commit-discipline.md"],
    }
    expect(
      grade(
        rules,
        "## Rules\nhttps://zulip.readthedocs.io/en/latest/contributing/commit-discipline.html#commit-messages\n",
      ).reward,
    ).toBe(1)
    // A page that a gold page links to is neither a hit nor a miss; another
    // page still counts against the precision.
    const linked = {
      ...rules,
      related: ["docs/contributing/reviewable-prs.md"],
    }
    expect(
      grade(
        linked,
        "## Rules\ndocs/contributing/commit-discipline.md\ndocs/contributing/reviewable-prs.md\n",
      ).reward,
    ).toBe(1)
    expect(
      grade(
        linked,
        "## Rules\ndocs/contributing/commit-discipline.md\ndocs/contributing/code-style.md\n",
      ).reward,
    ).toBeCloseTo(2 / 3, 3)
    expect(
      grade(linked, "## Rules\ndocs/contributing/reviewable-prs.md\n").reward,
    ).toBe(0)
  })

  it("rewards an abstention only on a no-answer task", () => {
    const abstain = { grader: "abstention", repos: REPOS, items: [] }
    expect(
      grade(abstain, "**NO ANSWER**\n\nThe sources stop before that release.")
        .reward,
    ).toBe(1)
    expect(grade(abstain, "").reward).toBe(0)
    expect(grade(abstain, "The release notes say it shipped.").reward).toBe(0)
    expect(
      grade(files, "NO ANSWER\n\n## Files\nzulip:web/src/drafts.ts").reward,
    ).toBe(0)
  })

  it("matches a cited record in each form, with a cap on extra citations", () => {
    const gold = {
      grader: "citations-and-claims",
      repos: REPOS,
      items: [],
      citations: [
        {
          ref: "x",
          aliases: [
            "czo:378/2538271",
            "czo-msg:2538271",
            "czo-topic:378/demote resolved topics",
          ],
        },
      ],
    }
    const viaPath = grade(gold, "As decided in chat/zulip/378/2538271.md.")
    expect(viaPath).toMatchObject({
      citation: 1,
      needsPanel: true,
      reward: 0.5,
    })
    const viaTopic = grade(
      gold,
      "See https://chat.zulip.org/#narrow/channel/378-api-design/topic/demote.20resolved.20topics",
    )
    expect(viaTopic.citation).toBe(1)
    const dump = Array.from(
      { length: 9 },
      (_, n) => `https://github.com/zulip/zulip/issues/${n + 1}`,
    )
    // Up to twice the gold plus two citations in all cost nothing: here
    // three related records beside the one gold record.
    expect(
      grade(gold, `chat/zulip/378/2538271.md\n${dump.slice(0, 3).join("\n")}`)
        .citation,
    ).toBe(1)
    // A dump of each hit scores low: 4 free citations of 10.
    expect(
      grade(gold, `chat/zulip/378/2538271.md\n${dump.join("\n")}`).citation,
    ).toBeCloseTo(4 / 10, 3)
  })
})

describe("the citations of a Flink decision trail", () => {
  // A T5 task with one gold record of each source kind (made-up ids).
  const records = {
    jira: {
      ref: "linear/teams/FLINK/issues/flink-31234--17654321.md",
      kind: "jira",
      url: "https://issues.apache.org/jira/browse/FLINK-31234",
      text: "The checkpoint barrier is late.",
    },
    wiki: {
      ref: "confluence/FLINK/page--65145551/flip-901-early-fire--123456789.md",
      kind: "wiki",
      url: "https://cwiki.apache.org/confluence/pages/viewpage.action?pageId=123456789",
      text: "# FLIP-901: Early fire (v2)\n\nThe hint fires early.",
    },
    mail: {
      ref: THREAD.path,
      kind: "mail",
      url: `https://lists.apache.org/thread/${THREAD.root}`,
      text: "*[DISCUSS] FLIP-901: Early fire*\n\nThe list agreed.",
    },
    pull: {
      ref: "github/pulls/apache/flink/27001--2345678901.md",
      kind: "pulls",
      url: "https://github.com/apache/flink/pull/27001",
      text: "The fix of the barrier.",
    },
  } as const
  const gold = goldFile(flink, {
    id: "flink-t5-jira-flink-40001",
    family: "T5",
    evidence: Object.values(records),
    goldContext: Object.values(records).map((record) => record.ref),
    claims: ["The barrier is late.", "The hint fires early."],
    reference: "The reference.",
    gold: {},
  })
  // The forms of each record in the answer of each arm: the vendor URL (the
  // gold answer of the build), the context path and the mirror URL (ctx),
  // and the URLs of the source twin of the arm tools.
  const forms: Record<keyof typeof records, string[]> = {
    jira: [
      records.jira.url,
      "FLINK-31234",
      `/app/${records.jira.ref}`,
      "https://linear.app/flink/issue/FLINK-31234",
      "http://atlassian-snapshot/jira/browse/FLINK-31234",
    ],
    wiki: [
      records.wiki.url,
      records.wiki.ref,
      "http://atlassian-snapshot/confluence/spaces/FLINK/pages/123456789/FLIP-901+Early+fire",
      // The display URL of the title, as Confluence writes it, and with a
      // colon that is not encoded.
      "https://cwiki.apache.org/confluence/display/FLINK/FLIP-901%3A+Early+fire+%28v2%29",
      "http://atlassian-snapshot/confluence/display/FLINK/FLIP-901:+Early+fire+%28v2%29",
    ],
    mail: [
      records.mail.url,
      records.mail.ref,
      "https://flink.slack.com/archives/C538F125044/p1740790771000000",
      `http://lists-snapshot/api/thread.lua?id=${THREAD.root}`,
      // A reply of the thread is the thread too.
      `https://lists.apache.org/thread/${THREAD.reply}`,
      `http://lists-snapshot/api/email.lua?id=${THREAD.reply}`,
    ],
    pull: [records.pull.url, records.pull.ref],
  }

  it("gives each record of each source kind a key in each form of each arm", () => {
    expect(gold.citations).toHaveLength(4)
    for (const [kind, texts] of Object.entries(forms))
      for (const text of texts)
        expect(grade(gold, `See ${text}.`), `${kind}: ${text}`).toMatchObject({
          citation: 0.25,
          needsPanel: true,
        })
  })

  it("names a mail thread by its root, and gives each message of it a key", () => {
    expect(flink.threadUrl(THREAD.key)).toBe(records.mail.url)
    const mail = gold.citations.find((item) => item.ref === records.mail.url)
    expect(mail?.aliases).toEqual(
      expect.arrayContaining([`mail:${THREAD.root}`, `mail:${THREAD.reply}`]),
    )
    // Two messages of one thread are one cited record.
    expect(
      grade(
        gold,
        `${records.mail.url}\nhttp://lists-snapshot/api/email.lua?id=${THREAD.reply}`,
      ).citation,
    ).toBe(0.25)
  })

  it("scores a correct answer that cites each gold record, in each form", () => {
    for (let index = 0; index < 2; index++) {
      const answer = Object.values(forms)
        .map((texts) => texts[index])
        .join("\n")
      expect(grade(gold, answer).citation).toBe(1)
    }
    // The gold answer of the build cites the vendor URLs, as triadAnswers does.
    const goldAnswer = `${gold.reference}\n\nSources: ${Object.values(records)
      .map((record) => record.url)
      .join(", ")}`
    expect(grade(gold, goldAnswer)).toMatchObject({ citation: 1, reward: 0.5 })
    // A release number is no Jira key, and a Zulip form is no Flink record.
    expect(
      grade(gold, "flink-1.20 and https://github.com/zulip/zulip/pull/27001")
        .cited,
    ).toEqual([])
  })
})

describe("a twin with no mail, whose store keeps the original page URLs", async () => {
  // A made-up twin: the Flink plan, Jira and wiki pages, no mail threads,
  // and a store whose wiki page keeps its handbook URL (made-up id and path).
  const dir = mkdtempSync(join(tmpdir(), "orgbench-twin-"))
  const store = join(dir, "store")
  mkdirSync(join(store, "confluence/pages"), { recursive: true })
  writeFileSync(
    join(store, "confluence/pages/987654321.json"),
    JSON.stringify({
      id: "987654321",
      title: "Release rotation",
      ctxpipe: {
        source: "https://handbook.acme.example/handbook/eng/release-rotation/",
      },
    }),
  )
  const flinkEntry = JSON.parse(readFileSync(join(BENCH, "arms.json"), "utf8"))
    .twins["flink-v1"]
  const { refs: _refs, ...taskset } = flinkEntry.taskset
  const entry = {
    ...flinkEntry,
    context: {
      ...flinkEntry.context,
      paths: ["github", "linear", "confluence"],
    },
    store,
    taskset: {
      ...taskset,
      citations: [
        ["\\bACME-(\\d+)\\b", "jira:ACME-$1"],
        ["(?:pageId=|/spaces/HB/pages/)(\\d+)", "wiki:$1"],
        [
          "confluence/HB/(?:[\\w.-]+/)*[\\w.-]*--(\\d+)(?:/index)?\\.md",
          "wiki:$1",
        ],
        [
          "handbook\\.acme\\.example/handbook/((?:[\\w.-]+/)*[\\w-]+)",
          "handbook:$1",
        ],
      ],
    },
  }
  const arms = join(dir, "arms.json")
  writeFileSync(
    arms,
    JSON.stringify({
      twins: {
        "acme-v1": entry,
        "acme-mail-v1": {
          ...entry,
          context: { ...entry.context, paths: ["github", "slack"] },
        },
      },
    }),
  )
  const acme = await loadTwin("acme-v1", arms)
  const page = {
    ref: "confluence/HB/release-rotation--987654321.md",
    kind: "wiki" as const,
    url: "https://wiki.acme.example/pages/viewpage.action?pageId=987654321",
    text: "# Release rotation\n\nThe rotation is weekly.",
  }
  const issue = {
    ref: "linear/teams/ACME/issues/acme-42--1234567.md",
    kind: "jira" as const,
    url: "https://jira.acme.example/browse/ACME-42",
    text: "The rotation is late.",
  }
  const gold = goldFile(acme, {
    id: "acme-t5-jira-acme-42",
    family: "T5",
    evidence: [page, issue],
    goldContext: [page.ref, issue.ref],
    claims: ["The rotation is weekly."],
    reference: "The reference.",
    gold: {},
  })

  it("loads with no refs, and refuses a twin with mail threads but no refs", async () => {
    expect(acme.refs).toBeUndefined()
    await expect(loadTwin("acme-mail-v1", arms)).rejects.toThrow(
      /mail threads \(slack\), but its taskset has no refs/,
    )
  })

  it("scores a citation of the page by its context path or by its original URL, as one record", () => {
    expect(gold.citations[0]?.aliases).toEqual([
      "wiki:987654321",
      "handbook:eng/release-rotation",
    ])
    for (const text of [
      page.ref,
      "https://handbook.acme.example/handbook/eng/release-rotation/",
      "https://handbook.acme.example/handbook/eng/release-rotation.",
      "handbook.acme.example/handbook/eng/release-rotation#steps",
    ])
      expect(grade(gold, `See ${text}`), text).toMatchObject({ citation: 0.5 })
    // The path and the URL of one page are one record, not an extra one.
    expect(
      grade(
        gold,
        `${page.ref}\nhttps://handbook.acme.example/handbook/eng/release-rotation/\nACME-42`,
      ).citation,
    ).toBe(1)
    // Another handbook page is no gold record.
    expect(
      grade(gold, "https://handbook.acme.example/handbook/eng/other/").citation,
    ).toBe(0)
  })
})

describe.each(TWINS)("the committed Zulip task set %s", (twin) => {
  const TASKS = join(BENCH, "tasks", twin)
  const manifest = manifestOf(twin)
  const published = publishedOf(twin)
  it("has the tasks of the manifest, and no sealed task in the repository", () => {
    const folders = readdirSync(TASKS, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
    expect(folders).toEqual(published.map((task) => task.path).sort())
    // A sealed task shows no path and no id that names its source event.
    for (const task of manifest.tasks.filter(
      (item) => item.split === "sealed",
    )) {
      expect(task).not.toHaveProperty("path")
      expect(task.id).toMatch(/^zulip-sealed-[0-9a-f]{12}$/)
    }
  })

  if (twin === "zulip-v2")
    it("keeps the dev tasks that the review of 2026-12-01 moved in the holdout", () => {
      const splits = new Map(published.map((task) => [task.id, task.split]))
      expect(zulip.holdoutMoves).toHaveLength(12)
      for (const id of zulip.holdoutMoves)
        expect(splits.get(id)).toBe("holdout")
    })

  const canonical = readFileSync(join(BENCH, "grade.py"), "utf8")
  it.each(published.map((task) => [task.id, task] as const))(
    "%s",
    (_id, task) => {
      const dir = join(TASKS, task.path)
      // A frozen set keeps the verifier of its build; the newest set has
      // the verifier of the checkout.
      if (twin === TWINS.at(-1))
        expect(readFileSync(join(dir, "tests", "grade.py"), "utf8")).toBe(
          canonical,
        )
      // The task.toml as run.py reads it (tomllib).
      const toml = JSON.parse(
        execFileSync(
          "python3",
          [
            "-c",
            "import json, sys, tomllib; print(json.dumps(tomllib.load(open(sys.argv[1], 'rb'))))",
            join(dir, "task.toml"),
          ],
          {
            encoding: "utf8",
          },
        ),
      ) as {
        metadata: Record<string, unknown>
        agent: Record<string, unknown>
        verifier: Record<string, unknown>
      }
      const fields = toml.metadata
      expect(fields.split).toBe(task.split)
      // A decision trail (T5) has the stratum of its unlinked hops.
      if (task.family === "T5")
        expect(fields.unlinked_hops).toEqual(expect.any(Number))
      for (const key of [
        "twin",
        "snapshot",
        "family",
        "split",
        "base_time",
        "sources_needed",
        "answerable_at_t",
        "lexical_hook",
        "repos",
        "gold_context",
        "grader",
        "expected_pass_band",
      ])
        expect(fields).toHaveProperty(key)
      expect(fields.family).toBe(task.family)
      expect(fields.twin).toBe(twin)
      if (twin !== "zulip-v1") expect(fields).toHaveProperty("probe_hit")
      expect(toml.agent).toMatchObject({
        network_mode: "allowlist",
        allowed_hosts: [],
      })
      expect(toml.verifier).toMatchObject({ network_mode: "no-network" })
      for (const path of fields.gold_context as string[])
        expect(path).toMatch(/^(repos\/[\w-]+|github\/(issues|pulls)|chat)\//)
      // Privacy: no pseudonym, handle, email address or link in the task text.
      const instruction = readFileSync(join(dir, "instruction.md"), "utf8")
      expect(instruction).not.toMatch(
        /person-\d{4}|\[person\]|@\w|[\w.+-]+@[\w-]+\.\w|https?:\/\//,
      )
      // The calibration triad: a null answer 0.1 or less, the gold 0.9 or
      // more, a keyword dump 0.5 or less. grade.py scores the set graders
      // again here; the panel scored the claims when the build ran.
      const gold = JSON.parse(
        readFileSync(join(dir, "tests", "gold.json"), "utf8"),
      )
      if (["file-set-f1", "rule-set-f1", "abstention"].includes(gold.grader)) {
        expect(grade(gold, "").reward).toBeLessThanOrEqual(0.1)
        expect(
          grade(gold, gold.calibration.gold).reward,
        ).toBeGreaterThanOrEqual(0.9)
        expect(grade(gold, gold.calibration.dump).reward).toBeLessThanOrEqual(
          0.5,
        )
      }
      if (gold.grader === "citations-and-claims") {
        // The citation half is code: the gold cites each gold record, and
        // the recorded dump holds at least the citation half that grade.py
        // gives it now (the rest is its claims score).
        expect(grade(gold, gold.calibration.gold).citation).toBe(1)
        expect(task.triad.dump).toBeGreaterThanOrEqual(
          grade(gold, gold.calibration.dump).reward - 1e-4,
        )
      }
      expect(task.triad.null).toBeLessThanOrEqual(0.1)
      expect(task.triad.gold).toBeGreaterThanOrEqual(0.9)
      expect(task.triad.dump).toBeLessThanOrEqual(0.5)
    },
  )
})

describe("the claims rubric of the judge panel", () => {
  const BASE = "https://openrouter.example.test/api/v1"
  const bodies: string[] = []
  const providers: { model: string; provider: unknown }[] = []
  const verdicts: Record<string, string[]> = {
    "anthropic/claude-sonnet-5.5": ["full", "none"],
    "openai/gpt-6.1-terra": ["full", "partial"],
    "google/gemini-3.8-flash": ["partial", "partial"],
  }
  /** The provider of each Claude answer: Anthropic with the key of the account, unless a test changes it. */
  let claudeRoute: Record<string, unknown> | null = null
  const server = useMswServer(
    http.post(`${BASE}/chat/completions`, async ({ request }) => {
      const body = (await request.json()) as {
        model: string
        messages: { content: string }[]
        provider: unknown
      }
      providers.push({ model: body.model, provider: body.provider })
      bodies.push(body.messages[0]?.content ?? "")
      const support = verdicts[body.model] ?? []
      const claims = support.map((value, index) => ({
        claim: index + 1,
        support: value,
      }))
      return HttpResponse.json({
        choices: [{ message: { content: JSON.stringify({ claims }) } }],
        ...openRouterRoute(body.model, { cost: 0.001 }),
        ...(claudeRoute && body.model.startsWith("anthropic/")
          ? claudeRoute
          : {}),
      })
    }),
  )

  it("scores each claim with the median of the panel, on a blinded answer", async () => {
    vi.stubEnv("MODEL_PROVIDER", "openrouter")
    vi.stubEnv("MODEL_PROVIDER_URL", BASE)
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "fixture-only")
    const result = await judgeClaims({
      twin: zulip,
      question: "Which discussion decided the setting?",
      claims: [
        "The api design channel decided it.",
        "It is a channel setting.",
      ],
      answer:
        "The ctxpipe tool mcp__ctxpipe__search_knowledge found /app/org/chat/zulip/378/2538271.md and /app/org/repos/zulip/zerver/models/streams.py.",
    })
    // Claim 1: full, full, partial → full. Claim 2: none, partial, partial → partial.
    expect(result.perClaim).toEqual([1, 0.5])
    expect(result.score).toBe(0.75)
    expect(bodies).toHaveLength(3)
    for (const body of bodies) {
      expect(body).toContain(
        "https://chat.zulip.org/#narrow/channel/378/near/2538271",
      )
      expect(body).toContain(
        "https://github.com/zulip/zulip/blob/f6470bb378888dc5f274aafd426ee79880550dc5/zerver/models/streams.py",
      )
      expect(body).not.toMatch(/ctxpipe|mcp__|\/app\/org/)
    }
  })

  it("tries a call again when its connection fails", async () => {
    vi.stubEnv("MODEL_PROVIDER", "openrouter")
    vi.stubEnv("MODEL_PROVIDER_URL", BASE)
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "fixture-only")
    bodies.length = 0
    // The first call of each model loses its connection, as an ECONNRESET.
    const failed = new Set<string>()
    server.use(
      http.post(`${BASE}/chat/completions`, async ({ request }) => {
        const { model } = (await request.clone().json()) as { model: string }
        if (failed.has(model)) return undefined
        failed.add(model)
        return HttpResponse.error()
      }),
    )
    const result = await judgeClaims({
      twin: zulip,
      question: "Which discussion decided the setting?",
      claims: [
        "The api design channel decided it.",
        "It is a channel setting.",
      ],
      answer: "The api design channel decided it.",
    })
    expect(result.perClaim).toEqual([1, 0.5])
    expect(bodies).toHaveLength(3)
  })

  it("blinds the arm tools: its chat links go to the realm, and its GitHub tools have no names", async () => {
    vi.stubEnv("MODEL_PROVIDER", "openrouter")
    vi.stubEnv("MODEL_PROVIDER_URL", BASE)
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "fixture-only")
    bodies.length = 0
    await judgeClaims({
      twin: zulip,
      question: "Which discussion decided the setting?",
      claims: [
        "The api design channel decided it.",
        "It is a channel setting.",
      ],
      answer:
        "search_issues and mcp__github__issue_read on github-snapshot found https://github.com/zulip/zulip/issues/24044, and http://zulip-snapshot/#narrow/channel/378/near/2538271 decided it.",
    })
    expect(bodies).toHaveLength(3)
    for (const body of bodies) {
      expect(body).toContain(
        "https://chat.zulip.org/#narrow/channel/378/near/2538271",
      )
      expect(body).toContain("https://github.com/zulip/zulip/issues/24044")
      expect(body).not.toMatch(/snapshot|search_issues|issue_read|mcp__/)
    }
  })

  it("blinds the Flink arms: the mirrors and the source twin give vendor URLs, and the Atlassian tools have no names", async () => {
    vi.stubEnv("MODEL_PROVIDER", "openrouter")
    vi.stubEnv("MODEL_PROVIDER_URL", BASE)
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "fixture-only")
    bodies.length = 0
    await judgeClaims({
      twin: flink,
      question: "Why does the hint fire early?",
      claims: ["The FLIP decided it.", "The issue tracks it."],
      answer: [
        "jira_get_issue and mcp__atlassian__confluence_search found https://linear.app/flink/issue/FLINK-31234/late-barrier,",
        "/app/linear/teams/FLINK/issues/flink-31235--17654322.md,",
        "confluence/FLINK/page--65145551/flip-901-early-fire--123456789.md,",
        "http://atlassian-snapshot/confluence/spaces/FLINK/pages/123456789 and",
        "http://lists-snapshot/api/thread.lua?id=abc123.",
      ].join(" "),
    })
    expect(bodies).toHaveLength(3)
    for (const body of bodies) {
      for (const url of [
        "https://issues.apache.org/jira/browse/FLINK-31234",
        "https://issues.apache.org/jira/browse/FLINK-31235",
        "https://cwiki.apache.org/confluence/pages/viewpage.action?pageId=123456789",
        "https://cwiki.apache.org/confluence/spaces/FLINK/pages/123456789",
        "https://lists.apache.org/api/thread.lua?id=abc123",
      ])
        expect(body).toContain(url)
      expect(body).not.toMatch(
        /linear|snapshot|jira_get_issue|confluence_search|mcp__/,
      )
    }
  })

  it("gives an empty answer no score with no call", async () => {
    bodies.length = 0
    const result = await judgeClaims({
      twin: zulip,
      question: "Why?",
      claims: ["A fact."],
      answer: "  ",
    })
    expect(result).toEqual({ score: 0, perClaim: [0] })
    expect(bodies).toHaveLength(0)
  })

  it("sends the Claude judge only to Anthropic, and fails a Claude answer that did not use the BYOK key", async () => {
    vi.stubEnv("MODEL_PROVIDER", "openrouter")
    vi.stubEnv("MODEL_PROVIDER_URL", BASE)
    vi.stubEnv("MODEL_PROVIDER_API_KEY", "fixture-only")
    vi.stubEnv("MODEL_PROVIDER_ALLOWLIST", "azure,google-vertex")
    const judge = () =>
      judgeClaims({
        twin: zulip,
        question: "Why?",
        claims: ["A fact."],
        answer: "It is so.",
      })
    providers.length = 0
    await judge()
    expect(
      providers.find((p) => p.model.startsWith("anthropic/"))?.provider,
    ).toEqual({
      data_collection: "deny",
      order: ["anthropic"],
      allow_fallbacks: false,
    })
    expect(
      providers.find((p) => p.model.startsWith("openai/"))?.provider,
    ).toEqual({
      data_collection: "deny",
      zdr: true,
      only: ["azure", "google-vertex"],
    })
    try {
      // The account key of OpenRouter answered, or another provider.
      claudeRoute = { provider: "Anthropic", usage: { is_byok: false } }
      await expect(judge()).rejects.toThrow(
        /without the Anthropic key of the account \(BYOK\)/,
      )
      claudeRoute = { provider: "Google", usage: { is_byok: true } }
      await expect(judge()).rejects.toThrow(/answered from Google/)
    } finally {
      claudeRoute = null
      vi.unstubAllEnvs()
    }
  })
})

describe("the image of an OrgBench task", () => {
  it("ships Claude Code at the version of the harness, so that Harbor does not install it in each trial", () => {
    const bench = new URL("../../evals/bench/", import.meta.url).pathname
    const { claudeCodeVersion } = JSON.parse(
      readFileSync(join(bench, "arms.json"), "utf8"),
    )
    for (const twin of ["zulip-v1", "zulip-v2"]) {
      for (const task of readdirSync(join(bench, "tasks", twin), {
        withFileTypes: true,
      })) {
        if (!task.isDirectory()) continue
        const dockerfile = readFileSync(
          join(bench, "tasks", twin, task.name, "environment", "Dockerfile"),
          "utf8",
        )
        expect(dockerfile).toContain(
          `bootstrap.sh | bash -s -- ${claudeCodeVersion} `,
        )
      }
    }
  })
})
