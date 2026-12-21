import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"

import { loadTwin, RUNNER } from "../../../../packages/orgbench/src/twin.ts"
import { goldFile } from "../../evals/bench/taskset.js"

/*
 * The gold.json of a task (`evals/bench/taskset.ts`) with the verifier of
 * the package (`grade.py`, run with python3 as the container runs it): each
 * record of a twin has a key in each form that an arm cites.
 */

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
      [join(RUNNER, "grade.py"), goldFile, "--answer", answerFile],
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
  const flinkEntry = JSON.parse(readFileSync(join(RUNNER, "arms.json"), "utf8"))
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
