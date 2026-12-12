import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { loadTwin } from "./twin.ts"

/*
 * The task set of the OrgBench Zulip twin (CTX-1664): the committed task
 * folders and their manifest, and the verifier (`runner/grade.py`, run with
 * python3 as the container runs it).
 */

const BENCH = new URL("../runner/", import.meta.url).pathname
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
    readFileSync(join(BENCH, "../tasks", twin, "dataset.json"), "utf8"),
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

describe.each(TWINS)("the committed Zulip task set %s", (twin) => {
  const TASKS = join(BENCH, "../tasks", twin)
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
    it("keeps the dev tasks that the review of 2026-12-01 moved in the holdout", async () => {
      const splits = new Map(published.map((task) => [task.id, task.split]))
      const { holdoutMoves } = await loadTwin("zulip-v2")
      expect(holdoutMoves).toHaveLength(12)
      for (const id of holdoutMoves) expect(splits.get(id)).toBe("holdout")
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

describe("the image of an OrgBench task", () => {
  it("ships Claude Code at the version of the harness, so that Harbor does not install it in each trial", () => {
    const bench = BENCH
    const { claudeCodeVersion } = JSON.parse(
      readFileSync(join(bench, "arms.json"), "utf8"),
    )
    for (const twin of ["zulip-v1", "zulip-v2"]) {
      for (const task of readdirSync(join(bench, "../tasks", twin), {
        withFileTypes: true,
      })) {
        if (!task.isDirectory()) continue
        const dockerfile = readFileSync(
          join(bench, "../tasks", twin, task.name, "environment", "Dockerfile"),
          "utf8",
        )
        expect(dockerfile).toContain(
          `bootstrap.sh | bash -s -- ${claudeCodeVersion} `,
        )
      }
    }
  })
})
