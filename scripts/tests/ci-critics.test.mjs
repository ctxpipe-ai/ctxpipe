import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { matchesGlob } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

// The critics of the code-review skill. The factory reads this file at the
// merge base of a PR (`factory review plan` and the merge gate), so these
// tests guard what main gives every later PR.
const root = fileURLToPath(new URL("../../", import.meta.url))
const { critics } = JSON.parse(
  readFileSync(`${root}.agents/skills/code-review/critics.json`, "utf8"),
)
const files = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" })
  .split("\n")
  .filter(Boolean)
const critic = (name) => critics.find((critic) => critic.name === name)
const assertSecurityRunsOn = (paths) => {
  const { triggers } = critic("security")
  for (const path of paths)
    assert.ok(
      triggers.some((trigger) => matchesGlob(path, trigger)),
      path,
    )
}

test("each critic names its inputs, and only Security may be not applicable", () => {
  assert.deepEqual(
    critics.map(({ name }) => name),
    ["spec", "standards", "simplicity", "security", "visual"],
  )
  for (const { name, inputs, notApplicable } of critics) {
    for (const input of inputs)
      assert.ok(
        files.some((file) => matchesGlob(file, input)),
        `${name}: ${input} matches no file`,
      )
    assert.equal(notApplicable.length > 0, name === "security", name)
  }
})

test("the Standards version holds the AGENTS.md of each app", () => {
  const { inputs } = critic("standards")
  for (const file of files.filter((file) => file.endsWith("AGENTS.md")))
    assert.ok(
      inputs.some((input) => matchesGlob(file, input)),
      file,
    )
})

test("Security runs on CI, install and check discovery paths, whatever the model says", () => {
  assert.equal(critic("security").fullReview, true)
  assertSecurityRunsOn([
    ".github/workflows/ci.yaml",
    ".github/merge-gate.json",
    "package.json",
    "apps/ui/package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "scripts/checks/list.mjs",
    ".npmrc",
  ])
})

test("Visual is a command critic that runs visual:review only on changed screenshots", () => {
  const { triggers, command, models } = critic("visual")
  assert.equal(models, undefined)
  assert.deepEqual(triggers, ["**/screenshots/*.screenshot.png"])
  assert.ok(
    matchesGlob(
      "apps/ui/src/components/screenshots/Button.Primary.desktop.screenshot.png",
      triggers[0],
    ),
  )
  assert.ok(!matchesGlob("apps/ui/src/components/Button.tsx", triggers[0]))
  // The paths come after `--`, so that a path cannot act as an option.
  const { run } = command
  assert.deepEqual(run.slice(0, 3), [
    "pnpm",
    "--reporter=silent",
    "visual:review",
  ])
  assert.deepEqual(run.slice(-2), ["--", "{paths}"])
  assert.equal(run[run.indexOf("--images") + 1], "{folder}/binary")
  // Jev alone decides each screenshot (ADR-063).
  assert.equal(run[run.indexOf("--judge") + 1], "jev")
  // The factory gives the rest of the spend limit of the PR (CTX-1233), so
  // that visual:review stops its own model calls there.
  assert.equal(run[run.indexOf("--budget-usd") + 1], "{budgetUsd}")
  // The rubric of the PR head judges, as data: the factory copies the head
  // file into the review folder, and the code stays the merge-base code
  // (ADR-063, CTX-1264).
  // The story files that the PR changes are head data too, so that a new
  // story is judged with its kind and purpose (CTX-1311).
  assert.deepEqual(command.headFiles, [
    "packages/visual-review/rubric.json",
    "apps/ui/**/*.stories.tsx",
  ])
  assert.equal(
    run[run.indexOf("--rubric") + 1],
    "{folder}/head/packages/visual-review/rubric.json",
  )
  assert.equal(run[run.indexOf("--head-stories") + 1], "{folder}/head")
  assert.ok(
    matchesGlob("apps/ui/src/routes/-home.stories.tsx", command.headFiles[1]),
  )
  const scripts = JSON.parse(
    readFileSync(`${root}package.json`, "utf8"),
  ).scripts
  assert.equal(
    scripts["visual:review"],
    "node packages/visual-review/src/command.ts",
  )
})

test("the Visual version holds the code of the command and the lockfile, not its tests", () => {
  // The factory reuses a stored visual verdict while the critic version
  // stays the same, so each file that can change a judgment is an input: the
  // merge-base rubric (the head rubric is in the key of a verdict), the
  // prompt, the model choice, the compare engine and the
  // dependencies. A test file is not, so a new test does not void the
  // stored verdicts.
  const { inputs } = critic("visual")
  const counted = (file) => inputs.some((input) => matchesGlob(file, input))
  const code = files.filter(
    (file) =>
      file.startsWith("packages/visual-review/src/") &&
      file.endsWith(".ts") &&
      !file.endsWith(".test.ts") &&
      file !== "packages/visual-review/src/compare/fixtures.ts",
  )
  assert.ok(code.length > 0)
  for (const file of [
    ...code,
    "packages/visual-review/package.json",
    "packages/visual-review/rubric.json",
    "package.json",
    "pnpm-lock.yaml",
  ])
    assert.ok(counted(file), `${file} is not an input of the visual critic`)
  for (const file of files.filter((file) => file.endsWith(".test.ts")))
    assert.ok(!counted(file), file)
})

test("Security runs on a diff that touches only agent instruction text", () => {
  assertSecurityRunsOn([
    ".ai/memory/lessons-learned.md",
    "AGENTS.md",
    "apps/ui/AGENTS.md",
    ".agents/rules/ai-memory.md",
    ".agents/skills/tdd/SKILL.md",
    ".claude/rules/ai-memory.md",
    ".cursor/rules/ai-memory.mdc",
    ".claude/settings.json",
    ".cursor/hooks.json",
    "opencode.json",
    ".opencode/memory-capture.md",
    ".ai/agents/issue-tracker.md",
    ".agents/skills/code-review/critics.json",
  ])
})

test("Security runs on a diff that touches only the doc of a component, but not on a changeset alone", () => {
  // The capture-lesson skill writes the rule of one component to its
  // README.md or to a doc that its AGENTS.md links (CTX-2230, CTX-2247).
  assertSecurityRunsOn([
    "README.md",
    "packages/cli/README.md",
    "apps/ui/DESIGN.md",
    "packages/orgbench/RUNNER.md",
    ...files.filter(
      (file) => file.endsWith(".md") && !file.startsWith(".changeset/"),
    ),
  ])
  const { triggers } = critic("security")
  assert.ok(
    !triggers.some((trigger) => matchesGlob(".changeset/a-fix.md", trigger)),
  )
})

test("The Standards version holds each doc of the rules of one component", () => {
  // lessons-learned.md lists these docs, so a rule keeps its Standards review
  // when it moves from there to a component.
  const lessons = readFileSync(`${root}.ai/memory/lessons-learned.md`, "utf8")
  const docs = [
    ...lessons.matchAll(/\]\(\.\.\/\.\.\/((?:apps|packages)\/[^)#]+\.md)\)/g),
  ]
    .map(([, path]) => path)
    .filter((path) => !path.endsWith("AGENTS.md"))
  assert.ok(new Set(docs).size >= 7)
  const { inputs } = critic("standards")
  for (const doc of docs)
    assert.ok(
      inputs.some((input) => matchesGlob(doc, input)),
      `${doc} is not an input of the Standards critic`,
    )
})
