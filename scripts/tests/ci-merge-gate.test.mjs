import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, matchesGlob, relative, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import { parse as parseYaml } from "yaml"

import {
  code,
  critics,
  criticsFail,
  criticsText,
  decideMode,
  describe,
  offPullRequestJobs,
  sameInEachRunJobs,
  shadow,
  summary,
} from "../checks/gate.mjs"
import { suiteRecord } from "../checks/lanes.mjs"
import { plan, readStore } from "../checks/plan.mjs"
import { schemaErrors } from "../checks/schema.mjs"
import {
  checkJobs,
  estimate,
  profiles,
  runsInOf,
  shard,
  shardMinutes,
  shardTargetSeconds,
  storybookBuildMinutes,
} from "../checks/shard.mjs"
import { hashed, programVersion, toolchain } from "../checks/toolchain.mjs"

const root = fileURLToPath(new URL("../../", import.meta.url))
const sha = (n) => String(n).repeat(40).slice(0, 40)
const key = (n) => String(n).repeat(64).slice(0, 64)
const pinned = {
  mode: "shadow",
  factory: { version: sha(1), sha256: key(2) },
  acceptAgentResults: true,
}

// The files that a run of the start files imports, spawns or reads, from the
// text of each module: each reference of `references` (below), and a script
// that a `json("x")` call spawns.
function closureOf(starts) {
  // Only a tracked file can change in a pull request. A generated file that
  // git ignores is not a definition.
  const tracked = new Set(
    spawnSync("git", ["ls-files"], { cwd: root, encoding: "utf8" })
      .stdout.split("\n")
      .filter(Boolean),
  )
  const seen = new Set()
  const visit = (file) => {
    if (seen.has(file)) return
    seen.add(file)
    if (!/\.(?:mjs|ts)$/.test(file)) return
    const text = readFileSync(join(root, file), "utf8")
    const found = [
      ...references(file),
      ...[...text.matchAll(/json\(\s*["'`]([^"'`$]+)["'`]/g)].map(
        (match) => match[1],
      ),
    ]
    for (const path of found)
      for (const candidate of [path, `${path}.ts`, `${path}.mjs`])
        if (tracked.has(candidate)) {
          visit(candidate)
          break
        }
  }
  starts.forEach(visit)
  return [...seen]
}

test("a change to a file that lists, defines or runs checks gives a full run, or a run that compares the listing of the base revision", () => {
  const files = closureOf([
    "scripts/checks/list.mjs",
    "scripts/checks/run.mjs",
    "scripts/checks/selected.mjs",
  ]).filter((file) => /\.(?:mjs|ts|json)$/.test(file))
  // The files that the listing or a runner reads and that stay lane inputs:
  // the key of each check that runs one holds it, so a change misses the
  // stored pass of that check.
  const keyed = new Set([
    // An input of each lane whose runner checks its report with it.
    "scripts/ci/check-test-report.mjs",
    // The deployed code that the key of the release check holds; that key
    // also holds the file itself (examples/aws-cdk-self-host/**).
    "examples/aws-cdk-self-host/scripts/lib/release/deployed-code.json",
  ])
  // The walk finds the known files, so a broken walk cannot pass.
  for (const known of [
    "scripts/checks/families.mjs",
    "scripts/checks/lanes.mjs",
    "scripts/checks/storybook.mjs",
    "scripts/checks/visual.mjs",
    "scripts/checks/projects.mjs",
    "scripts/checks/rerun-failed.mjs",
    "scripts/checks/non-portable.json",
    "scripts/ci/vitest-launch.mjs",
    "scripts/ci/projects.json",
    "apps/ui/.storybook/check-modules.mjs",
    "apps/codesearch/scripts/run-vitest-contracts.mjs",
    ...keyed,
  ])
    assert.ok(files.includes(known), `walk reaches ${known}`)
  // A package file is a lane input of each check of its package
  // (scripts/checks/README.md, Lanes). Each other file gives a full run, or
  // names a definition of checks: the plan then compares the two listings.
  for (const file of [
    ...files.filter(
      (file) => !keyed.has(file) && !file.endsWith("package.json"),
    ),
    ".npmrc",
  ]) {
    const decided = decideMode({
      config: pinned,
      event: "pull_request",
      fork: false,
      changed: [file],
    })
    assert.ok(
      decided.mode === "full" ||
        decided.definitions?.includes(file) ||
        decided.runner?.includes(file),
      file,
    )
  }
  // The runner files run the selector: the plan adds the floor of a runner
  // change (withRunnerFloor in plan.mjs).
  for (const file of [
    "scripts/checks/run.mjs",
    "scripts/checks/selected.mjs",
    "scripts/checks/rerun-failed.mjs",
    "scripts/ci/prerequisites.mjs",
  ])
    assert.deepEqual(
      decideMode({
        config: pinned,
        event: "pull_request",
        fork: false,
        changed: [file],
      }),
      { mode: "select", reason: "shadow", runner: [file] },
      file,
    )
  // The map of the prerequisites is a definition: the key of each check that
  // has a prerequisite holds it (prerequisiteInputs).
  assert.deepEqual(
    decideMode({
      config: pinned,
      event: "pull_request",
      fork: false,
      changed: ["scripts/checks/prerequisites.mjs"],
    }),
    {
      mode: "select",
      reason: "shadow",
      definitions: ["scripts/checks/prerequisites.mjs"],
    },
  )
  // The files that the listing imports and that run the checks of every
  // family stay full-run inputs: a project key does not hold them, and the
  // toolchain record is part of each key.
  for (const file of [
    "scripts/checks/families.mjs",
    "scripts/checks/toolchain.mjs",
    "scripts/ci/vitest-launch.mjs",
  ])
    assert.equal(
      decideMode({
        config: pinned,
        event: "pull_request",
        fork: false,
        changed: [file],
      }).mode,
      "full",
      file,
    )
  // A full run accepts no stored pass, also when the selector found one. Thus
  // no pass of the old definition of a check counts.
  const full = plan({
    config: { ...pinned, mode: "gate" },
    inputs: inputs({
      "mode.json": {
        mode: "full",
        reason: "gate inputs changed: scripts/checks/visual.mjs",
      },
      "selection.json": selection(),
    }),
    needs: needs(),
    store: readStore(undefined),
  })
  assert.equal(full.mode, "full")
  assert.equal(full.hits, undefined)
  assert.deepEqual(full.jobs, {})
})

test("no code that lists checks imports or reads a runner file", () => {
  // A runner file runs the selector because it cannot change which checks
  // exist or the entry of a check (gate.mjs mode). The base listing does not
  // compare it.
  const listing = closureOf(["scripts/checks/list.mjs"])
  // The walk finds the known files, so a broken walk cannot pass.
  for (const known of [
    "scripts/checks/families.mjs",
    "scripts/checks/prerequisites.mjs",
    "scripts/ci/vitest-launch.mjs",
  ])
    assert.ok(listing.includes(known), `walk reaches ${known}`)
  for (const file of listing)
    assert.equal(
      decideMode({
        config: pinned,
        event: "pull_request",
        fork: false,
        changed: [file],
      }).runner,
      undefined,
      `the listing reaches the runner file ${file}`,
    )
})

test("a change to one prerequisite selects and misses the keys of exactly the checks that need it; a change to shared code misses all of them", async () => {
  const { prerequisites } = await import("../checks/prerequisites.mjs")
  const { listChecks } = await import("../checks/families.mjs")
  const folder = "scripts/checks/prerequisites"
  const module = (name) => `${folder}/${name}.mjs`
  const shared = module("shared")
  // One module for each prerequisite, and the shared helpers.
  assert.deepEqual(
    readdirSync(join(root, folder)).sort(),
    [
      ...Object.keys(prerequisites).map((name) => `${name}.mjs`),
      "shared.mjs",
    ].sort(),
  )
  // A module is a runner file: the selector runs, and the plan adds the
  // floor of a runner change, which the LLM stage cannot drop.
  for (const name of [...Object.keys(prerequisites), "shared"])
    assert.deepEqual(
      decideMode({
        config: pinned,
        event: "pull_request",
        fork: false,
        changed: [module(name)],
      }),
      { mode: "select", reason: "shadow", runner: [module(name)] },
      name,
    )
  // No code outside the modules imports or reads one: the runner starts each
  // module as a process (prepare in prerequisites.mjs). Thus only a key that
  // lists a module as an input holds it, and not the import closure of the
  // runner or of the listing.
  const outside = sources().filter((file) => !file.startsWith(`${folder}/`))
  assert.ok(
    outside.includes("scripts/checks/run.mjs"),
    "the walk finds run.mjs",
  )
  for (const file of outside)
    for (const path of references(file))
      assert.ok(!path.startsWith(`${folder}/`), `${file} reaches ${path}`)
  // Each module imports the shared helpers, so a change to them misses the
  // key of each check that has a prerequisite. A selector selects a project
  // check only by an input that the change matches, so each such check also
  // lists the shared helpers.
  for (const name of Object.keys(prerequisites))
    assert.ok(closureOf([module(name)]).includes(shared), name)
  // The key of a check holds the module of each prerequisite that it needs,
  // and no other module. The global setup of the backend Vitest configs runs
  // the converter itself, so those checks hold its module too.
  const { checks } = await listChecks()
  const keyed = checks.filter(
    (check) => check.prerequisites?.length && !check.stochastic,
  )
  assert.ok(keyed.length > 100, "the listing has checks with prerequisites")
  for (const check of checks) {
    const setup = check.inputs.includes(
      "apps/backend/src/test/global-setup-converter.ts",
    )
    assert.equal(
      check.inputs.includes("scripts/checks/prerequisites.mjs"),
      keyed.includes(check) || setup,
      check.id,
    )
    assert.equal(
      check.inputs.includes(shared),
      keyed.includes(check) || setup,
      check.id,
    )
    for (const name of Object.keys(prerequisites))
      assert.equal(
        check.inputs.includes(module(name)),
        (keyed.includes(check) && check.prerequisites.includes(name)) ||
          (name === "converter" && setup),
        `${check.id}: ${name}`,
      )
  }
  // Thus a change to one prerequisite misses the keys of only some checks.
  const docsMdx = keyed.filter((check) =>
    check.inputs.includes(module("docs-mdx")),
  )
  assert.ok(docsMdx.length > 0 && docsMdx.length < keyed.length / 10)
})

test("the base listing job runs no code of the PR, and the plan reads its listing by its id", () => {
  const { jobs } = parseYaml(readFileSync(join(root, ciYaml), "utf8"))
  const job = jobs["merge-gate-base-listing"]
  assert.equal(job.needs, "merge-gate-manifest")
  assert.match(
    job.if,
    /needs\.merge-gate-manifest\.outputs\.definitions == 'true'/,
  )
  assert.deepEqual(job.permissions, { contents: "read" })
  const [checkout, overlay, node, listing, upload] = job.steps
  assert.equal(job.steps.length, 5)
  assert.equal(checkout.with["persist-credentials"], false)
  // Before any step runs a program of the checkout, the base versions
  // replace each list-time file and each file that decides the tools and
  // the dependencies. The PR versions are removed first.
  assert.match(
    overlay.run,
    /rm -rf \$LIST_TIME_PATHS\n\s*git ls-files -z \| .*"\$INSTALL_FILES".*\| xargs -0 -r rm -rf\n.*\n\s*git archive HEAD\^1 \$LIST_TIME_PATHS \| tar -x\n\s*xargs -0 -r git archive HEAD\^1 -- < "\$RUNNER_TEMP\/install-files" \| tar -x/,
  )
  const install = new RegExp(job.env.INSTALL_FILES)
  for (const file of [
    "package.json",
    "apps/ui/package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ".npmrc",
    ".pnpmfile.cjs",
    ".corepack.env",
    ".node-version",
    "patches/a.patch",
    "scripts/node_modules",
    "apps/node_modules/x/index.js",
  ])
    assert.ok(install.test(file), file)
  // The tools come from pinned actions and the base files: no cache that a
  // run of the PR can write, and no .corepack.env.
  assert.ok(node.uses.startsWith("actions/setup-node@"))
  assert.equal(node.with.cache, undefined)
  assert.equal(listing.env.COREPACK_ENV_FILE, "0")
  assert.match(
    listing.run,
    /pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile --store-dir "\$RUNNER_TEMP\/pnpm-store"/,
  )
  assert.match(listing.run, /node scripts\/checks\/list\.mjs > /)
  assert.equal(upload.id, "preserve")
  // Each module that the listing imports, and the Storybook config that
  // buildIndex loads, is at a list-time path.
  const paths = job.env.LIST_TIME_PATHS.split(" ")
  const at = (file) =>
    paths.some((path) => file === path || file.startsWith(`${path}/`))
  const imported = new Set()
  const visit = (file) => {
    if (imported.has(file)) return
    imported.add(file)
    const text = readFileSync(join(root, file), "utf8")
    for (const [, path] of text.matchAll(
      /(?:from\s+|import\(\s*)["'](\.{1,2}\/[^"']+)["']/g,
    ))
      visit(relative(root, resolve(root, dirname(file), path)))
  }
  visit("scripts/checks/list.mjs")
  assert.ok(imported.has("apps/ui/.storybook/check-modules.mjs"))
  for (const file of [...imported, "apps/ui/.storybook/main.ts"])
    assert.ok(at(file), file)
  // The Storybook config that buildIndex loads decides which stories exist,
  // so a change to it is a definition of checks. A committed package folder,
  // or a link with that name, in a folder that the listing loads a package
  // through gives a full run.
  assert.deepEqual(
    decideMode({
      config: pinned,
      event: "pull_request",
      fork: false,
      changed: ["apps/ui/.storybook/main.ts"],
    }).definitions,
    ["apps/ui/.storybook/main.ts"],
  )
  for (const file of [
    "scripts/node_modules/@jridgewell/sourcemap-codec/index.js",
    "node_modules/x/index.js",
    "apps/node_modules/x/index.js",
    "apps/ui/node_modules/x/index.js",
    "scripts/node_modules",
    // A package folder beside the prerequisite modules is no runner file.
    "scripts/checks/prerequisites/node_modules/x/index.js",
  ])
    assert.equal(
      decideMode({
        config: pinned,
        event: "pull_request",
        fork: false,
        changed: ["scripts/checks/visual.mjs", file],
      }).mode,
      "full",
      file,
    )
  // The plan reads the listing only by the artifact id of its job, and the
  // manifest that the selector keyed from the select job.
  assert.equal(
    job.outputs["artifact-id"],
    "${{ steps.preserve.outputs.artifact-id }}",
  )
  assert.ok(
    jobs["merge-gate-plan"].steps.some(
      (step) =>
        step.with?.["artifact-ids"] ===
        "${{ needs.merge-gate-base-listing.outputs.artifact-id }}",
    ),
  )
  assert.ok(
    jobs["merge-gate-select"].steps.some((step) =>
      step.run?.includes(
        'cp "$RUNNER_TEMP/inputs/manifest.json" "$out/manifest.json"',
      ),
    ),
  )
  // The LLM stage decides such a run too (ADR-064).
  assert.doesNotMatch(jobs["merge-gate-llm"].if, /definitions/)
})

test("a committed node_modules folder gives a full run only in a folder that a gate step can load a package through, and elsewhere the key of each check that can load it holds it", async () => {
  // Node loads a bare import only from the node_modules folder of the folder
  // of the importing file and of each parent folder, by the real path of the
  // file. Thus a node_modules folder changes only what the code below its
  // parent folder loads. When that code is not a gate input, a PR can change
  // it directly, and that is a lane input too. So only the folders of the
  // gate inputs and their parents matter. The code that a gate step runs from
  // the checkout is in them: the listing (a test above keeps its files gate
  // inputs), toolchain.mjs and the local actions. The gate code of the base
  // revision runs from $RUNNER_TEMP, outside the checkout.
  const tracked = spawnSync("git", ["ls-files"], {
    cwd: root,
    encoding: "utf8",
  })
    .stdout.split("\n")
    .filter((file) => file && !/(?:^|\/)node_modules(?:\/|$)/.test(file))
  // `read` gives the base revision a folder at each path (`git show` of a
  // tree), or no path at all.
  const folderInBase = () => "tree HEAD^1:x\n\nx\n"
  const noPathInBase = () => {
    throw new Error("fatal: path does not exist in HEAD^1")
  }
  const mode = (path, read = folderInBase) =>
    decideMode({
      config: pinned,
      event: "pull_request",
      fork: false,
      changed: [path],
      read,
    })
  const gateInput = (path) => {
    if (path === ciYaml) return true
    const decided = mode(path)
    return (
      decided.mode === "full" ||
      [decided.gateInputs, decided.runner, decided.definitions].some((list) =>
        list?.includes(path),
      )
    )
  }
  const inputs = tracked.filter(gateInput)
  assert.ok(
    inputs.includes("scripts/checks/list.mjs"),
    "the walk finds the gate inputs",
  )
  // The folders of these files and their parents.
  const folders = (files) => {
    const out = new Set()
    for (const file of files) {
      const parts = file.split("/").slice(0, -1)
      for (let i = parts.length; i >= 0; i--)
        out.add(parts.slice(0, i).join("/"))
    }
    return out
  }
  const gateFolders = folders(inputs)
  // No link is on the path of a gate input, so its real folders are these. A
  // PR that puts a link there changes the path of a gate input, and that
  // gives a full run.
  const realRoot = realpathSync(root)
  for (const file of inputs)
    assert.equal(realpathSync(join(root, file)), join(realRoot, file), file)
  // In each folder of the tree, a committed package folder, or a link with
  // that name, gives a full run exactly when a gate step can load a package
  // through it. Elsewhere it is a lane input when the base revision has the
  // package folder, such as the committed test fixtures of scip-tsrs. A new
  // package folder gives the full run once: no key holds it yet. A link named
  // node_modules that points out of its folder (to a gate folder, or out of
  // the checkout) is a new package folder too, and later it changes only what
  // the code of its own folder loads. Git writes no file through a link, so a
  // PR cannot add a file below one.
  for (const folder of folders(tracked)) {
    const at = folder ? `${folder}/node_modules` : "node_modules"
    for (const path of [
      at,
      `${at}/x/index.js`,
      `${at}/x/node_modules/y/index.js`,
    ]) {
      const full = { mode: "full", reason: `gate inputs changed: ${path}` }
      assert.deepEqual(
        mode(path),
        gateFolders.has(folder) ? full : { mode: "select", reason: "shadow" },
        path,
      )
      assert.deepEqual(mode(path, noPathInBase), full, path)
      // A link or a file at that path in the base revision is no folder.
      assert.deepEqual(
        mode(path, () => "../elsewhere"),
        full,
        path,
      )
    }
    // A new package folder in a known one gives the full run too.
    const nested = `${at}/x/node_modules/y/index.js`
    assert.deepEqual(
      mode(nested, (folder) =>
        folder === at ? folderInBase() : noPathInBase(),
      ),
      { mode: "full", reason: `gate inputs changed: ${nested}` },
      nested,
    )
  }
  // A lane input selects only the checks whose key holds it. The selector
  // widens a lane for an uncovered file only when the file is not code, and a
  // trace records no node_modules path. Thus each committed package folder
  // outside the gate folders is below a `/**` input of a check, and of each
  // check whose file is below its parent folder (such a check can load it).
  // A new file in the folder then matches the same inputs.
  const { listChecks } = await import("../checks/families.mjs")
  const { checks } = await listChecks()
  const holds = (check, folder) =>
    check.inputs.some(
      (input) =>
        input.endsWith("/**") && `${folder}/`.startsWith(input.slice(0, -2)),
    )
  const committed = spawnSync("git", ["ls-files"], {
    cwd: root,
    encoding: "utf8",
  })
    .stdout.split("\n")
    .filter((file) => /(?:^|\/)node_modules\//.test(file))
  const packageFolders = new Set(
    committed.map((path) => /^(?:[^/]+\/)*?node_modules(?=\/)/.exec(path)[0]),
  )
  assert.ok(packageFolders.size, "the walk finds the committed package folders")
  for (const packageFolder of packageFolders) {
    const folder = packageFolder.slice(0, -"/node_modules".length)
    if (gateFolders.has(folder)) continue
    assert.ok(
      checks.some((check) => holds(check, packageFolder)),
      packageFolder,
    )
    for (const check of checks)
      if (check.file.startsWith(`${folder}/`))
        assert.ok(holds(check, packageFolder), `${check.id}: ${packageFolder}`)
  }
})

test("a data file that only its own check reads is a lane input; one that the listing or a runner reads gives a full run", async () => {
  const mode = (path) =>
    decideMode({
      config: pinned,
      event: "pull_request",
      fork: false,
      changed: [path],
    })
  // The baselines of two policy checks, and the exemptions of another.
  for (const path of [
    "scripts/ci/module-scope-values-baseline.json",
    "scripts/ci/page-story-exemptions.json",
    "scripts/ci/component-descriptions-allowlist.json",
  ])
    assert.deepEqual(mode(path), { mode: "select", reason: "shadow" }, path)
  const gateInput = (path) => {
    const decided = mode(path)
    return (
      decided.mode === "full" ||
      !!decided.gateInputs?.includes(path) ||
      !!decided.definitions?.includes(path)
    )
  }
  const { listProjects } = await import("../checks/projects.mjs")
  const checks = listProjects()
  const files = sources()
  const data = readdirSync(join(root, "scripts/ci"))
    .filter((name) => name.endsWith(".json"))
    .map((name) => `scripts/ci/${name}`)
  assert.ok(data.length >= 8, "the walk finds the data files")
  for (const path of data) {
    const readers = files.filter((file) => references(file).includes(path))
    assert.ok(readers.length, `${path} has a reader`)
    // A gate input reads it: the listing, a runner or a prerequisite. A
    // prerequisite module is no gate input (the key of each check that needs
    // it holds it), but the runner runs it for checks of each family.
    const gated = readers.filter(
      (reader) =>
        gateInput(reader) || reader.startsWith("scripts/checks/prerequisites/"),
    )
    assert.equal(gateInput(path), gated.length > 0, `${path}: ${gated}`)
    if (gated.length) continue
    // Else each reader is a check that holds it in its key, so a change
    // selects that check and misses its stored pass.
    for (const reader of readers) {
      const own = checks.filter((check) => check.file === reader)
      assert.ok(own.length, `${path}: ${reader} is a check`)
      for (const check of own)
        assert.ok(
          check.inputs.some((input) => matchesGlob(path, input)),
          `${check.id} holds ${path} in its key`,
        )
    }
  }
})

test("only a same-repo pull_request without gate input changes runs the selector", () => {
  const mode = (overrides) =>
    decideMode({
      config: pinned,
      event: "pull_request",
      fork: false,
      changed: ["apps/ui/src/a.tsx", "apps/ui/README.md"],
      ...overrides,
    })
  assert.deepEqual(mode({}), { mode: "select", reason: "shadow" })
  assert.deepEqual(mode({ event: "schedule" }), {
    mode: "full",
    reason: "event schedule",
  })
  assert.deepEqual(mode({ fork: true }), { mode: "full", reason: "fork PR" })
  for (const path of [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "apps/ui/package.json",
    "packages/cli/package.json",
  ])
    assert.deepEqual(mode({ changed: [path] }), {
      mode: "select",
      reason: "shadow",
    })
  for (const path of [
    ".github/actions/setup/action.yml",
    "scripts/checks/families.mjs",
    "scripts/checks/toolchain.mjs",
    "scripts/ci/vitest-launch.mjs",
    ".npmrc",
  ])
    assert.deepEqual(mode({ changed: ["apps/a.ts", path] }), {
      mode: "full",
      reason: `gate inputs changed: ${path}`,
    })
  // A patch is a definition of checks: the base listing installs without
  // the patches of the PR, and the lockfile in each key holds the patch
  // hash. A real full-run input beside a patch still gives the full run,
  // and the reason names only that input.
  const patches = [
    "patches/@tanstack__ai-opencode@0.4.14.patch",
    "patches/@tanstack__ai-opencode@1.0.1.patch",
    "patches/fast-json-patch@3.1.1.patch",
  ]
  assert.deepEqual(
    mode({ changed: ["pnpm-lock.yaml", ...patches, "scripts/ci/pins.json"] }),
    {
      mode: "select",
      reason: "shadow",
      definitions: [...patches, "scripts/ci/pins.json"],
    },
  )
  for (const path of [".npmrc", "scripts/checks/families.mjs"])
    assert.deepEqual(mode({ changed: [...patches, path] }), {
      mode: "full",
      reason: `gate inputs changed: ${path}`,
    })
  assert.deepEqual(mode({ changed: ["patches/node_modules/x.js"] }), {
    mode: "full",
    reason: "gate inputs changed: patches/node_modules/x.js",
  })
  // A definition of checks runs the selector, and the plan compares the
  // listing of the PR with the listing of the base revision.
  for (const path of [
    "scripts/checks/list.mjs",
    "scripts/checks/lanes.mjs",
    "scripts/checks/visual.mjs",
    "scripts/checks/projects.mjs",
    "scripts/checks/non-portable.json",
    "scripts/ci/test-suite.mjs",
    "scripts/ci/test-weights.json",
    "apps/ui/.storybook/check-modules.mjs",
    "patches/a.patch",
  ])
    assert.deepEqual(mode({ changed: ["apps/a.ts", path] }), {
      mode: "select",
      reason: "shadow",
      definitions: [path],
    })
  for (const path of [
    ".github/workflows/deploy.yaml",
    "scripts/checks/README.md",
    ".node-version",
    "scripts/ci/check-secret-jobs.mjs",
  ])
    assert.equal(mode({ changed: ["apps/a.ts", path] }).mode, "select", path)
  assert.match(
    mode({
      changed: Array.from({ length: 7 }, (_, i) => `.github/actions/${i}`),
    }).reason,
    /: \.github\/actions\/0, .*\.github\/actions\/4 and 2 more$/,
  )
  assert.deepEqual(
    mode({ config: { ...pinned, factory: { version: null, sha256: null } } }),
    { mode: "full", reason: "selector unavailable: no pinned factory release" },
  )
  assert.equal(mode({ config: { ...pinned, mode: "off" } }).mode, "full")
  // Both the shadow and the gate mode select.
  assert.deepEqual(mode({ config: { ...pinned, mode: "gate" } }), {
    mode: "select",
    reason: "gate",
  })
})

test("a change to the gate code or its pin runs the selector, and only the other gate inputs give a full run", () => {
  const mode = (changed) =>
    decideMode({ config: pinned, event: "pull_request", fork: false, changed })
  for (const path of [
    ".github/merge-gate.json",
    "scripts/checks/gate.mjs",
    "scripts/checks/plan.mjs",
    "scripts/checks/shard.mjs",
    "scripts/checks/schema.mjs",
    "scripts/checks/schema/manifest.v1.schema.json",
  ])
    assert.deepEqual(mode(["apps/a.ts", path]), {
      mode: "select",
      reason: "shadow",
      gateInputs: [path],
    })
  // The reason names only the inputs that give the full run.
  assert.deepEqual(
    mode([
      ".github/merge-gate.json",
      "scripts/checks/projects.mjs",
      "scripts/checks/selected.mjs",
      "scripts/checks/families.mjs",
      "scripts/checks/toolchain.mjs",
    ]),
    {
      mode: "full",
      reason:
        "gate inputs changed: scripts/checks/families.mjs, scripts/checks/toolchain.mjs",
    },
  )
  // A runner file beside the gate code runs the selector with both.
  assert.deepEqual(
    mode(["scripts/checks/gate.mjs", "scripts/checks/run.mjs"]),
    {
      mode: "select",
      reason: "shadow",
      gateInputs: ["scripts/checks/gate.mjs"],
      runner: ["scripts/checks/run.mjs"],
    },
  )
})

test("the key of each test of the CI scripts holds the gate code and the pin", async () => {
  // The plan runs these tests for a change to the gate code or the pin
  // (withGateTests), and accepts a hit: its key holds the changed file.
  const { listProjects } = await import("../checks/projects.mjs")
  const tests = listProjects().filter((check) =>
    check.id.startsWith("policy:tests-"),
  )
  assert.ok(
    tests.some(
      (check) =>
        check.id ===
        "policy:tests-ci-merge-gate:scripts/tests/ci-merge-gate.test.mjs",
    ),
  )
  for (const path of [
    ".github/merge-gate.json",
    "scripts/checks/gate.mjs",
    "scripts/checks/schema/selection.v1.schema.json",
  ])
    for (const check of tests)
      assert.ok(
        check.inputs.some((input) => matchesGlob(path, input)),
        `${check.id}: ${path}`,
      )
})

// The repo paths that a source file imports or reads: a relative module
// specifier (`from`, `import()`), a `new URL(<path>, import.meta.url)`, and a
// `join(root, <path>)`.
function references(file) {
  const text = readFileSync(join(root, file), "utf8")
  const near = (path) => relative(root, resolve(root, dirname(file), path))
  return [
    ...[
      ...text.matchAll(/(?:from\s+|import\(\s*)["'](\.{1,2}\/[^"']+)["']/g),
    ].map((match) => near(match[1])),
    ...[
      ...text.matchAll(
        /new URL\(\s*["'`]([^"'`$:]+)["'`],\s*import\.meta\.url/g,
      ),
    ].map((match) => near(match[1])),
    ...[...text.matchAll(/join\(\s*root,\s*["'`]([^"'`$]+)["'`]/g)].map(
      (match) => match[1],
    ),
  ]
}

// The tracked source files outside the tests and the stories.
const sources = () =>
  spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .stdout.split("\0")
    .filter(
      (file) =>
        /\.(?:mjs|cjs|js|mts|ts|tsx)$/.test(file) &&
        !file.startsWith("scripts/tests/") &&
        !/\.(?:test|spec|stories)\./.test(file),
    )

test("no code of a PR run imports or reads a gate input that the base revision decides", () => {
  // The gate jobs run these files of the base revision. Any other code runs
  // the version of the PR, so it must not reach one of them.
  const decided = (path) =>
    decideMode({
      config: pinned,
      event: "pull_request",
      fork: false,
      changed: [path],
    }).gateInputs?.includes(path)
  // The walk finds the known references, so a broken walk cannot pass.
  for (const [file, path] of [
    ["scripts/checks/run.mjs", "scripts/checks/families.mjs"],
    ["scripts/checks/shard.mjs", "scripts/ci/test-weights.json"],
    ["scripts/checks/families.mjs", "scripts/checks/non-portable.json"],
    ["scripts/checks/projects.mjs", "scripts/ci/projects.json"],
  ])
    assert.ok(references(file).includes(path), `${file} reads ${path}`)
  assert.ok(decided("scripts/checks/plan.mjs"))
  for (const file of sources().filter((file) => !decided(file)))
    for (const path of references(file))
      assert.ok(!decided(path), `${file} runs the PR version of ${path}`)
})

test("each gate job runs the gate code and reads the pin of the base revision", () => {
  const { jobs } = parseYaml(
    readFileSync(join(root, ".github/workflows/ci.yaml"), "utf8"),
  )
  // A job without a credential takes the gate code and the pin of the first
  // parent of the merge revision of a PR, and fails when git fails. A job
  // with a credential runs no repository script, so it takes only the pin;
  // it runs only on a pull_request.
  const steps = {
    gate: "The gate of the base revision",
    pin: "The pin of the base revision",
  }
  const first = (job, name) =>
    jobs[job].steps.find((step) => step.name === name).run
  const gateStep = first("merge-gate-manifest", steps.gate)
  assert.match(
    gateStep,
    /\[ "\$GITHUB_EVENT_NAME" != pull_request \] \|\| rev=HEAD\^1/,
  )
  assert.match(gateStep, /set -o pipefail/)
  assert.match(
    first("merge-gate-select", steps.pin),
    /git show HEAD\^1:\.github\/merge-gate\.json > "\$RUNNER_TEMP\/gate\/\.github\/merge-gate\.json"/,
  )
  const gateCode =
    /scripts\/checks\/(?:gate|plan|shard|schema)\.mjs|\.github\/merge-gate\.json/
  const fromBase =
    /"\$RUNNER_TEMP\/gate\/(?:scripts\/checks\/gate\.mjs|\.github\/merge-gate\.json)"/g
  const gate = {
    "merge-gate-manifest": "gate",
    "merge-gate-select": "pin",
    "merge-gate-llm": "pin",
    "merge-gate-critics": "pin",
    // It holds the R2 key of the preview bucket and runs the pinned release.
    "storybook-preview": "pin",
    "merge-gate-plan": "gate",
    "merge-gate": "gate",
  }
  for (const [job, kind] of Object.entries(gate)) {
    const at = jobs[job].steps.findIndex((step) => step.name === steps[kind])
    assert.ok(at > 0, `${job} has no step "${steps[kind]}"`)
    assert.equal(
      jobs[job].steps[at].run,
      first(
        kind === "gate" ? "merge-gate-manifest" : "merge-gate-select",
        steps[kind],
      ),
      job,
    )
    // The step needs the first parent: a checkout of depth 0 or at least 2.
    const depth = jobs[job].steps[0].with?.["fetch-depth"]
    assert.ok(depth === 0 || depth >= 2, `${job} fetch-depth ${depth}`)
    for (const [index, step] of jobs[job].steps.entries()) {
      if (index === at) continue
      const text = `${step.run ?? ""}`
      if (index < at) assert.ok(!text.includes("$RUNNER_TEMP/gate/"), job)
      assert.ok(
        !gateCode.test(text.replace(fromBase, "")),
        `${job}: step ${step.name ?? step.uses} runs the gate code or reads the pin of the checkout`,
      )
    }
  }
  // Another job that reads the pin or the gate code of its checkout runs
  // only on main: on the schedule, or by hand on main.
  for (const [job, { steps: list = [], if: condition = "" }] of Object.entries(
    jobs,
  ))
    if (!(job in gate) && list.some((step) => gateCode.test(step.run ?? "")))
      // Only the two events, and only as equal tests: a negated test would
      // let the job run on a pull_request.
      assert.deepEqual(
        [
          ...new Set(
            [...condition.matchAll(/github\.event_name ([!=])= .(\w+)./g)].map(
              (match) => `${match[1]}= ${match[2]}`,
            ),
          ),
        ].sort(),
        ["== schedule", "== workflow_dispatch"],
        job,
      )
})

// The text of one job of a workflow, from its key to the next job.
const workflowJob = (workflow, name) => {
  const start = workflow.indexOf(`\n  ${name}:\n`)
  assert.ok(start > 0, name)
  return workflow.slice(start, workflow.indexOf("\n\n  ", start + 1))
}

// The mode of a PR that changes ci.yaml from the committed text to `head`.
// The hunks come from git, as in CI: `git diff -U0` of the two sides.
const ciYaml = ".github/workflows/ci.yaml"
function ciYamlMode(head, changed = [ciYaml]) {
  const base = readFileSync(join(root, ciYaml), "utf8")
  const directory = mkdtempSync(join(tmpdir(), "ctxpipe-ci-yaml-"))
  writeFileSync(join(directory, "base"), base)
  writeFileSync(join(directory, "head"), head)
  return decideMode({
    config: pinned,
    event: "pull_request",
    fork: false,
    changed,
    read: (_, side) => (side === "base" ? base : head),
    diff: () =>
      spawnSync("git", ["diff", "--no-index", "-U0", "base", "head"], {
        cwd: directory,
        encoding: "utf8",
      }).stdout,
  })
}

test("a ci.yaml change only in the steps of check jobs runs the selector with those jobs", () => {
  const base = readFileSync(join(root, ciYaml), "utf8")
  const lintStep = base.replace(
    "      - name: Lint and policy output\n",
    "      - run: pnpm lint:extra\n      - name: Lint and policy output\n",
  )
  assert.deepEqual(ciYamlMode(lintStep), {
    mode: "select",
    reason: "shadow",
    jobs: ["lint"],
  })
  assert.deepEqual(
    ciYamlMode(
      lintStep.replace(
        "run: node --test apps/codesearch/scripts/fetch-releases.test.mjs",
        "run: node --test apps/codesearch/scripts/*.test.mjs",
      ),
    ).jobs,
    ["codesearch", "lint"],
  )
  const full = { mode: "full", reason: `gate inputs changed: ${ciYaml}` }
  // A hunk before `jobs:`.
  assert.deepEqual(
    ciYamlMode(base.replace("name: CI\n", "name: CI checks\n")),
    full,
  )
  // A merge gate job.
  assert.deepEqual(
    ciYamlMode(base.replace("did not finish in 3 minutes", "did not finish")),
    full,
  )
  // A job that runs no check, and a job `name`.
  assert.deepEqual(
    ciYamlMode(base.replace('echo "Test shards:', 'echo "Shards:')),
    full,
  )
  assert.deepEqual(
    ciYamlMode(base.replace("name: Lint and format\n", "name: Lint\n")),
    full,
  )
  // A `needs` line of a check job.
  assert.deepEqual(
    ciYamlMode(
      base.replace(
        "    needs: [merge-gate-plan, storybook-build]\n",
        "    needs: [merge-gate-plan, storybook-build, lint]\n",
      ),
    ),
    full,
  )
  // A step or a job that only a full run uses: a gated run would skip it.
  const once = (from, to) => {
    assert.equal(base.split(from).length, 2, from)
    return base.replace(from, to)
  }
  for (const head of [
    once(
      `node scripts/ci/test-suite.mjs \${{ matrix.lane }} --shard`,
      `node scripts/ci/test-suite.mjs \${{ matrix.lane }} --bail --shard`,
    ),
    once(
      "node scripts/ci/test-suite.mjs ui $(",
      "node scripts/ci/test-suite.mjs ui --bail $(",
    ),
    once(
      "      - name: UI tests\n",
      "      - name: UI tests\n        timeout-minutes: 20\n",
    ),
  ])
    assert.deepEqual(ciYamlMode(head), full)
  const requiredJob = workflowJob(base, "storybook-required")
  assert.deepEqual(
    ciYamlMode(
      base.replace(
        requiredJob,
        requiredJob.replace(/\n {6}- /, "\n      - run: true\n      - "),
      ),
    ),
    full,
  )
  // The gated step of the same job stays scoped.
  assert.deepEqual(
    ciYamlMode(
      once(
        "      - name: Selected UI, CLI and CDK tests (merge gate)\n",
        "      - name: Selected UI, CLI and CDK tests (merge gate)\n        timeout-minutes: 20\n",
      ),
    ).jobs,
    ["package-tests"],
  )
  // A gate input that the base revision decides keeps the rule.
  assert.deepEqual(ciYamlMode(lintStep, [ciYaml, "scripts/checks/gate.mjs"]), {
    mode: "select",
    reason: "shadow",
    jobs: ["lint"],
    gateInputs: ["scripts/checks/gate.mjs"],
  })
  // A changed action is a gate input of its own.
  assert.deepEqual(
    ciYamlMode(lintStep, [ciYaml, ".github/actions/a/action.yml"]),
    {
      mode: "full",
      reason: `gate inputs changed: ${ciYaml}, .github/actions/a/action.yml`,
    },
  )
})

test("a ci.yaml change in the steps of Migrations or of a job that no pull_request runs keeps the selector", () => {
  const base = readFileSync(join(root, ciYaml), "utf8")
  // The workflow with one more step at the start of the steps of a job.
  // A function gives the replacement: the job text holds `$'`.
  const withStep = (text, job) => {
    const before = workflowJob(text, job)
    return text.replace(before, () =>
      before.replace(/\n {4}steps:\n/, "\n    steps:\n      - run: true\n"),
    )
  }
  for (const job of [
    "migrate",
    "results-writer",
    "nightly-tickets",
    "trace",
    "layer-cache",
  ])
    assert.deepEqual(
      ciYamlMode(withStep(base, job)),
      { mode: "select", reason: "shadow" },
      job,
    )
  // With a step of a check job, the checks of that job run without hits.
  assert.deepEqual(
    ciYamlMode(withStep(withStep(base, "results-writer"), "lint")),
    {
      mode: "select",
      reason: "shadow",
      jobs: ["lint"],
    },
  )
  const full = { mode: "full", reason: `gate inputs changed: ${ciYaml}` }
  // Another key of such a job: its `if:` decides whether a PR runs it.
  const writer = workflowJob(base, "results-writer")
  assert.deepEqual(
    ciYamlMode(
      base.replace(writer, () =>
        writer.replace("always() && github.ref", "always() || github.ref"),
      ),
    ),
    full,
  )
  // The steps of a gate job decide which checks run and which passes count,
  // and only a full run runs the job Tests.
  for (const job of ["merge-gate-manifest", "merge-gate-plan", "test"])
    assert.deepEqual(ciYamlMode(withStep(base, job)), full, job)
})

// True when a job with this `if:` can run on a pull_request: the event is
// pull_request, the ref is the merge ref, the outputs of a job that a
// pull_request does not run are empty, and the other jobs succeeded.
function runsOnPullRequest(condition) {
  if (!condition) return true
  const expression = condition
    .replace(/\$\{\{|\}\}/g, "")
    .replace(/\b(?:always|success)\(\)|!cancelled\(\)/g, "true")
    .replace(/github\.event_name/g, "'pull_request'")
    .replace(/github\.ref\b/g, "'refs/pull/1/merge'")
    .replace(/needs\.([\w-]+)\.outputs\.[\w-]+/g, (_, job) =>
      offPullRequestJobs.has(job) ? "''" : "'x'",
    )
    .replace(/needs\.([\w-]+)\.result/g, (_, job) =>
      offPullRequestJobs.has(job) ? "'skipped'" : "'success'",
    )
    .replace(/([!=])=/g, "$1==")
  assert.match(expression, /^[\s\w'/().&|!=[\]-]*$/, condition)
  return Function(`return (${expression})`)()
}

test("a job whose steps a change may touch without a full run runs no check, and runs on no pull_request, or runs in the same way in each mode", () => {
  const workflow = readFileSync(join(root, ciYaml), "utf8")
  const { jobs } = parseYaml(workflow)
  // The evaluator reads each form of these conditions.
  assert.equal(runsOnPullRequest(jobs.lint.if), true)
  assert.equal(runsOnPullRequest(jobs["merge-gate-plan"].if), true)
  for (const job of offPullRequestJobs) {
    assert.ok(jobs[job], job)
    assert.ok(!checkJobs.has(job), job)
    assert.equal(runsOnPullRequest(jobs[job].if), false, job)
  }
  for (const job of sameInEachRunJobs) {
    assert.ok(!checkJobs.has(job), job)
    assert.equal(runsOnPullRequest(jobs[job].if), true, job)
    // No step or condition depends on the mode or a lane of the gate.
    assert.doesNotMatch(workflowJob(workflow, job), /merge-gate|matrix\./, job)
  }
})

test("each mode or lane condition of a check job has a form that the full-run rule reads", () => {
  // gate.mjs finds a step or job that only a full run uses by its text. A
  // new form of condition must get a rule there first, then a place here.
  const workflow = readFileSync(join(root, ".github/workflows/ci.yaml"), "utf8")
  const known = new Set([
    "needs.merge-gate-plan.outputs.mode != 'gate'",
    "needs.merge-gate-plan.outputs.mode == 'gate'",
    "matrix.lane != 'selected'",
    "matrix.lane == 'selected'",
    // A step that runs in each mode: the selected lane is not backend.
    "matrix.lane != 'backend'",
  ])
  for (const name of [...checkJobs, "storybook-build"].filter((job) =>
    workflow.includes(`\n  ${job}:\n`),
  )) {
    const text = workflowJob(workflow, name).replace(/\n\s*#[^\n]*/g, "")
    for (const [atom] of text.matchAll(
      /[\w.-]*(?:outputs\.mode|matrix\.lane)\b(?:\s*[!=]=\s*'[^']*')?/g,
    ))
      if (!/^\S*matrix\.lane$/.test(atom) || /[!=]=/.test(atom))
        assert.ok(known.has(atom), `${name}: ${atom}`)
    // The job form `mode != 'gate' || <its output> != ''` runs in a gated
    // run; any other alternative would hide a full-run-only job.
    for (const [, rest] of text.matchAll(/mode != 'gate' \|\|([^)]*)\)/g))
      assert.match(
        rest,
        /^ needs\.merge-gate-plan\.outputs\.[\w-]+ != ''$/,
        name,
      )
    assert.equal(
      (text.match(/mode != 'gate' \|\|/g) ?? []).length,
      [
        ...text.matchAll(
          /\(needs\.merge-gate-plan\.outputs\.mode != 'gate' \|\|/g,
        ),
      ].length,
      name,
    )
  }
})

test("the checks of the jobs of a job-scoped ci.yaml change run, without their hits", () => {
  const decision = decide({
    files: {
      "mode.json": {
        mode: "select",
        reason: "shadow",
        jobs: ["lint", "test-shards"],
      },
    },
  })
  const ran = Object.fromEntries(
    decision.ran.map((item) => [item.id, item.reason]),
  )
  assert.equal(ran["lint:oxlint:.oxlintrc.json"], "lane input apps/**")
  assert.equal(
    ran["vitest:backend:apps/backend/src/f.test.ts"],
    "ci.yaml changed in job lint, test-shards",
  )
  assert.ok("vitest:backend:apps/backend/src/g.test.ts" in ran)
  assert.deepEqual(
    decision.hits.map((item) => item.id),
    ["storybook:required:apps/ui/src/c.stories.tsx#c--one"],
  )
  assert.equal(decision.selection.counts.selected, 8)
})

test("the committed merge gate config is valid and in gate mode", () => {
  const config = JSON.parse(
    readFileSync(join(root, ".github/merge-gate.json"), "utf8"),
  )
  assert.equal(config.mode, "gate")
  assert.equal(config.acceptAgentResults, true)
  assert.equal(config.acceptPrResults, true)
  assert.ok(
    config.factory.version === null ||
      /^[0-9a-f]{40}$/.test(config.factory.version),
  )
})

const hit = (id, source, hostKind = "sandbox") => ({
  id,
  key: key(3),
  source,
  provenance: {
    hostKind,
    createdAt: "2026-10-26T10:00:00Z",
    commit: sha(4),
    dirty: false,
    factoryVersion: "0.1.0",
    inputs: { mode: "traced", files: 3, traceCommit: sha(5), toolchain: {} },
  },
})

// A record in the format of `factory check --json`.
const selection = (overrides = {}) => ({
  schemaVersion: 1,
  variant: "b",
  base: sha(6),
  trace: { commit: sha(7), checks: 787 },
  counts: {
    selected: 6,
    variantA: 30,
    total: 40,
    changed: 2,
    stochasticOmitted: 25,
  },
  selected: [
    {
      id: "vitest:ui:apps/ui/src/a.test.tsx",
      lane: "ui",
      file: "apps/ui/src/a.test.tsx",
      reason: {
        kind: "covers",
        path: "apps/ui/src/a.tsx",
        lines: [3, 9],
        chosen: 1,
        candidates: 2,
      },
    },
    {
      id: "vitest:backend:apps/backend/src/b.test.ts",
      lane: "backend",
      file: "apps/backend/src/b.test.ts",
      reason: { kind: "imports", chain: ["x.ts", "apps/backend/src/b.ts"] },
    },
    {
      id: "storybook:required:apps/ui/src/c.stories.tsx#c--one",
      lane: "required",
      file: "apps/ui/src/c.stories.tsx",
      reason: { kind: "changed" },
    },
    {
      id: "vitest:contracts:apps/backend/src/d.contract.test.ts",
      lane: "contracts",
      file: "apps/backend/src/d.contract.test.ts",
      reason: { kind: "input", input: "package.json", chain: [] },
    },
    {
      id: "lint:oxlint:.oxlintrc.json",
      lane: "oxlint",
      file: ".oxlintrc.json",
      reason: { kind: "input", input: "apps/**", chain: [] },
    },
    {
      id: "typecheck:ui:apps/ui/tsconfig.json",
      lane: "ui",
      file: "apps/ui/tsconfig.json",
      reason: { kind: "input", input: "apps/ui/**", chain: [] },
    },
  ],
  omitted: [
    {
      id: "vitest:backend:apps/backend/src/f.test.ts",
      lane: "backend",
      reason: "not reached",
    },
    {
      id: "vitest:backend:apps/backend/src/g.test.ts",
      lane: "backend",
      reason: "reached, but not needed to cover the changed lines",
    },
  ],
  degraded: false,
  untraced: [],
  notes: [
    `variant B: trace of commit ${sha(7).slice(0, 12)} (2 days old; 787 traced checks), k = 3`,
  ],
  timingsMs: { total: 2252 },
  cache: {
    shared: true,
    hits: [
      hit("storybook:required:apps/ui/src/c.stories.tsx#c--one", "ci", "ci"),
      hit("vitest:contracts:apps/backend/src/d.contract.test.ts", "agent"),
      hit("lint:oxlint:.oxlintrc.json", "agent"),
    ],
    misses: [
      { id: "vitest:ui:apps/ui/src/a.test.tsx", key: key(8), mode: "traced" },
    ],
    unkeyed: [],
    notes: [],
    timingsMs: { inputs: 118, keys: 189, lookup: 40 },
  },
  ...overrides,
})

const needs = (overrides = {}) =>
  Object.fromEntries(
    Object.entries({
      "merge-gate-manifest": "success",
      "merge-gate-select": "success",
      lint: "success",
      typecheck: "success",
      "test-shards": "failure",
      "package-tests": "success",
      test: "failure",
      "production-builds": "success",
      packages: "success",
      "storybook-required": "success",
      "storybook-plays": "success",
      codesearch: "success",
      migrate: "success",
      "upgrade-from-previous-release": "success",
      ...overrides,
    }).map(([name, result]) => [name, { result, outputs: {} }]),
  )

const records = [
  { id: "vitest:ui:apps/ui/src/a.test.tsx", status: "passed" },
  {
    id: "vitest:contracts:apps/backend/src/d.contract.test.ts",
    status: "passed",
  },
  { id: "typecheck:ui:apps/ui/tsconfig.json", status: "passed" },
  { id: "vitest:backend:apps/backend/src/b.test.ts", status: "failed" },
  { id: "vitest:backend:apps/backend/src/f.test.ts", status: "failed" },
  { id: "vitest:backend:apps/backend/src/f.test.ts", status: "passed" },
]

const jobs = {
  jobs: [
    ["Merge gate manifest", 0, 1],
    ["Merge gate selection", 1, 2],
    ["backend tests (shard 1/4)", 0, 12],
    ["contracts tests (shard 1/5)", 0, 8],
    ["Production build (ui)", 0, 2],
    ["Migrations (fresh schema)", 0, 1],
    ["Merge gate (shadow)", 12, null],
  ].map(([name, start, end]) => ({
    name,
    started_at: new Date(Date.UTC(2026, 9, 27, 10, start)).toISOString(),
    completed_at:
      end === null
        ? null
        : new Date(Date.UTC(2026, 9, 27, 10, end)).toISOString(),
  })),
}

function inputs(files) {
  const directory = mkdtempSync(join(tmpdir(), "ctxpipe-merge-gate-"))
  for (const [name, value] of Object.entries(files))
    writeFileSync(join(directory, name), JSON.stringify(value))
  return directory
}

const decide = (options = {}) =>
  shadow({
    config: pinned,
    inputs: inputs({
      "mode.json": { mode: "select", reason: "shadow" },
      "selection.json": selection(),
      ...options.files,
    }),
    records,
    needs: needs(options.needs),
    jobs,
    run: { id: "1", attempt: 1, pr: 7, sha: sha(9) },
    ...options.shadow,
  })

test("the gated verdict needs one accepted result for each selected check", () => {
  const decision = decide()
  assert.equal(decision.mode, "shadow")
  assert.equal(decision.fullRun.verdict, "fail")
  assert.equal(decision.gatedRun.verdict, "fail")
  assert.deepEqual(
    decision.ran.map(({ id, result }) => [id, result]),
    [
      ["vitest:ui:apps/ui/src/a.test.tsx", "passed"],
      ["vitest:backend:apps/backend/src/b.test.ts", "failed"],
      ["typecheck:ui:apps/ui/tsconfig.json", "passed"],
    ],
  )
  assert.deepEqual(
    decision.hits.map(({ id, class: kind }) => [id, kind]),
    [
      ["storybook:required:apps/ui/src/c.stories.tsx#c--one", "ci"],
      ["vitest:contracts:apps/backend/src/d.contract.test.ts", "agent"],
      ["lint:oxlint:.oxlintrc.json", "agent"],
    ],
  )
  assert.deepEqual(decision.hitClasses, { ci: 1, agent: 2 })
  assert.equal(decision.metrics.selectionAgreement, "agree")
  assert.equal(decision.metrics.overallAgreement, "agree")
  assert.deepEqual(decision.metrics.flakyJobs, [])
  assert.deepEqual(decision.metrics.recall, {
    failed: 2,
    ran: 1,
    escaped: [
      {
        id: "vitest:backend:apps/backend/src/f.test.ts",
        why: "omitted: not reached",
      },
    ],
    // Hits and omitted checks without a record: reported, not counted.
    unverified: [
      {
        id: "lint:oxlint:.oxlintrc.json",
        result: "missing result (job lint: success)",
      },
      {
        id: "storybook:required:apps/ui/src/c.stories.tsx#c--one",
        result: "missing result (job storybook-required: success)",
      },
      {
        id: "vitest:backend:apps/backend/src/g.test.ts",
        result: "missing result (job test-shards: failure)",
      },
    ],
  })
  assert.deepEqual(decision.metrics.contradictions, [])
  assert.equal(decision.selection.traceAgeDays, 2)
  assert.deepEqual(decision.omitted, {
    byLane: {
      backend: {
        "not reached": 1,
        "reached, but not needed to cover the changed lines": 1,
      },
    },
    stochastic: 25,
  })
})

test("without acceptAgentResults an agent hit runs, and a failed hit is a contradiction", () => {
  const decision = decide({
    shadow: { config: { ...pinned, acceptAgentResults: false } },
    needs: { "storybook-required": "failure" },
  })
  assert.deepEqual(
    decision.hits.map(({ id }) => id),
    ["storybook:required:apps/ui/src/c.stories.tsx#c--one"],
  )
  assert.ok(decision.ran.some(({ id }) => id === "lint:oxlint:.oxlintrc.json"))
  // The required job failed, so the story has no known result: not a
  // contradiction. A record that says failed is one.
  assert.deepEqual(decision.metrics.contradictions, [])
  const contradicted = shadow({
    config: pinned,
    inputs: inputs({
      "mode.json": { mode: "select", reason: "shadow" },
      "selection.json": selection(),
    }),
    records: [
      {
        id: "storybook:required:apps/ui/src/c.stories.tsx#c--one",
        status: "failed",
      },
    ],
    needs: needs(),
    jobs,
    run: { id: "1", attempt: 1, pr: 7, sha: sha(9) },
  })
  assert.deepEqual(contradicted.metrics.contradictions, [
    { id: "storybook:required:apps/ui/src/c.stories.tsx#c--one", class: "ci" },
  ])
})

test("a selected check without a result is a missing result, and the gated run fails", () => {
  const decision = decide({
    needs: { "test-shards": "success", test: "success" },
    shadow: {
      records: records.filter(({ id }) => !id.startsWith("typecheck")),
    },
  })
  assert.equal(
    decision.ran.find(({ id }) => id.startsWith("typecheck")).result,
    "missing result (job typecheck: success)",
  )
  assert.equal(decision.gatedRun.verdict, "fail")
  // The full run passed: only the gated run fails.
  assert.equal(decision.fullRun.verdict, "pass")
  assert.equal(decision.metrics.overallAgreement, "false failure")
})

test("a selected check with an error or no record counts as a full-run failure in the recall", () => {
  const passed = records.map((record) => ({ ...record, status: "passed" }))
  const decisionWith = (changed) =>
    decide({
      needs: { "test-shards": "success", test: "success" },
      shadow: {
        records: passed
          .filter(
            ({ id }) => changed !== "missing" || !id.startsWith("typecheck"),
          )
          .map((record) =>
            changed === "error" && record.id.startsWith("typecheck")
              ? { ...record, status: "error" }
              : record,
          )
          .concat(
            // The omitted check errored, and the hit has no record.
            [
              {
                id: "vitest:backend:apps/backend/src/g.test.ts",
                status: "error",
              },
            ],
          ),
      },
    })
  for (const changed of ["error", "missing"]) {
    const decision = decisionWith(changed)
    assert.equal(decision.gatedRun.verdict, "fail")
    assert.equal(decision.metrics.recall.failed, 1)
    assert.equal(decision.metrics.recall.ran, 1)
    assert.deepEqual(decision.metrics.recall.escaped, [])
    // The full run did not prove the check either: the selection agrees.
    assert.equal(decision.metrics.selectionAgreement, "agree")
    assert.deepEqual(
      decision.metrics.recall.unverified.map(({ id, result }) => [id, result]),
      [
        ["lint:oxlint:.oxlintrc.json", "missing result (job lint: success)"],
        [
          "storybook:required:apps/ui/src/c.stories.tsx#c--one",
          "missing result (job storybook-required: success)",
        ],
        ["vitest:backend:apps/backend/src/g.test.ts", "error"],
      ],
    )
    const text = summary(decision)
    assert.match(
      text,
      /Omitted or hit checks that the full run did not prove: 3\./,
    )
    assert.match(text, /Not proved by the full run/)
  }
})

test("the agreement metrics count a cancelled run apart and name the flaky jobs", () => {
  const cancelled = decide({ needs: { codesearch: "cancelled" } })
  assert.equal(cancelled.metrics.selectionAgreement, "cancelled")
  assert.equal(cancelled.metrics.overallAgreement, "cancelled")
  const passing = records.map((record) => ({ ...record, status: "passed" }))
  const escape = decide({
    shadow: {
      records: [
        ...passing,
        { id: "vitest:backend:apps/backend/src/f.test.ts", status: "failed" },
      ],
    },
  })
  assert.equal(escape.metrics.selectionAgreement, "escape")
  assert.equal(escape.metrics.overallAgreement, "escape")
  // Only an always-run job fails: both runs fail, and no check fails.
  const always = decide({
    needs: { "test-shards": "success", test: "success", packages: "failure" },
    shadow: { records: passing },
  })
  assert.equal(always.metrics.selectionAgreement, "agree")
  assert.equal(always.metrics.overallAgreement, "agree")
  const rerun = decide({
    shadow: {
      jobs: { jobs: [{ name: "Typecheck", conclusion: "success" }] },
      earlier: {
        jobs: [
          { name: "Typecheck", conclusion: "failure" },
          { name: "Lint and format", conclusion: "failure" },
        ],
      },
    },
  })
  assert.deepEqual(rerun.metrics.flakyJobs, ["Typecheck"])
})

test("an always-run job that fails fails the gated run", () => {
  const decision = decide({
    needs: { "test-shards": "success", test: "success", migrate: "failure" },
    shadow: { records: [] },
  })
  assert.equal(decision.gatedRun.verdict, "fail")
  assert.deepEqual(decision.gatedRun.failedAlwaysRun, ["migrate"])
})

test("every fallback gives a full run with the reason", () => {
  const full = (options) => {
    const decision = decide(options)
    assert.equal(decision.mode, "full")
    assert.equal(decision.gatedRun.verdict, decision.fullRun.verdict)
    return decision.reason
  }
  assert.equal(
    full({ files: { "mode.json": { mode: "full", reason: "fork PR" } } }),
    "fork PR",
  )
  assert.equal(
    full({ needs: { "merge-gate-select": "failure" } }),
    "selector unavailable: select job failure",
  )
  // The select job names the exact cause.
  const cause = inputs({ "mode.json": { mode: "select", reason: "shadow" } })
  writeFileSync(
    join(cause, "select-cause.txt"),
    "the selector release does not match the pinned SHA-256\n",
  )
  assert.equal(
    shadow({
      config: pinned,
      inputs: cause,
      records: [],
      needs: needs({ "merge-gate-select": "failure" }),
      jobs,
      run: {},
    }).reason,
    "selector unavailable: the selector release does not match the pinned SHA-256",
  )
  assert.match(
    full({ files: { "selection.json": selection({ schemaVersion: 2 }) } }),
    /^selector unavailable: the record does not match the schema \(\$\.schemaVersion/,
  )
  assert.equal(
    shadow({
      config: pinned,
      inputs: inputs({}),
      records: [],
      needs: needs({ "merge-gate-manifest": "failure" }),
      jobs,
      run: {},
    }).reason,
    "manifest job failure",
  )
})

test("the summary heading names the mode of the run and the config mode", () => {
  const text = (config, files) => summary(decide({ files, shadow: { config } }))
  const fallback = {
    "mode.json": { mode: "full", reason: "gate inputs changed: .npmrc" },
  }
  const gateFull = text({ ...pinned, mode: "gate" }, fallback)
  assert.ok(gateFull.startsWith("## Merge gate (full run)\n"), gateFull)
  assert.match(
    gateFull,
    /\*\*Mode:\*\* full \(`gate inputs changed: \.npmrc`\); config mode `gate`\./,
  )
  assert.ok(!gateFull.includes("shadow"))
  const shadowFull = text(pinned, fallback)
  assert.ok(shadowFull.startsWith("## Merge gate (full run)\n"))
  assert.match(shadowFull, /config mode `shadow`/)
  // A gate config whose plan job left no plan.json: the full run gates.
  const gateNoPlan = text({ ...pinned, mode: "gate" })
  assert.ok(gateNoPlan.startsWith("## Merge gate (full run)\n"))
  assert.match(
    gateNoPlan,
    /\*\*Mode:\*\* full \(no gate plan\), config mode `gate`; gated run would:/,
  )
  const shadowRun = text(pinned)
  assert.ok(shadowRun.startsWith("## Merge gate (shadow)\n"))
  assert.match(
    shadowRun,
    /\*\*Mode:\*\* shadow, config mode `shadow`; gated run would: \*\*fail\*\*/,
  )
})

test("the cost compares the measured full run with the estimated gated run", () => {
  const { cost } = decide().metrics
  // Full run: every job but the merge gate jobs.
  assert.equal(cost.fullRunMinutes, 23)
  assert.equal(cost.parts.manifestAndSelect, 2)
  // Production build and migrations. The lint and policy checks are in the
  // shards of the project profile.
  assert.equal(cost.parts.alwaysRun, 3)
  assert.deepEqual(Object.keys(cost.shards).sort(), [
    "database",
    "node",
    "project",
  ])
  assert.ok(cost.gatedRunMinutes < cost.fullRunMinutes)
  assert.equal(cost.fullRunWallMinutes, 12)
})

test("the published text escapes PR values and names no writer", () => {
  const evil = "apps/ui/src/x|<img src=x>`@team‮\n::error::bad.test.tsx"
  const base = selection()
  base.selected[0].id = evil
  base.cache.hits[0].provenance.who = "email-sha256:0123456789abcdef"
  const decision = decide({ files: { "selection.json": base } })
  const text = summary(decision, "https://example.com/run")
  assert.ok(text.includes(code(evil)))
  // A code span shows HTML as text; the value cannot close the span.
  assert.match(text, /`[^`\n]*<img[^`\n]*`/)
  assert.ok(!/^::/m.test(text))
  assert.ok(!text.includes("‮"))
  assert.ok(!text.includes("email-sha256"))
  assert.match(text, /gated run would: \*\*fail\*\*/)
  assert.equal(code("a`b|c"), "`a'b\\|c`")
})

test("each selection reason has one line", () => {
  assert.equal(
    describe({
      kind: "covers",
      path: "a.ts",
      lines: [1, 4],
      chosen: 1,
      candidates: 9,
    }),
    "covers a.ts:1-4 (1 of 9)",
  )
  assert.equal(
    describe({ kind: "imports", chain: ["t", "b.ts"] }),
    "imports b.ts",
  )
  assert.equal(describe({ kind: "newKind" }), "newKind")
})

test("a gated run packs its checks into the fewest shards that hold the target, up to today's shard count", () => {
  assert.equal(shardTargetSeconds, 600)
  // A few short checks: one shard for each profile.
  const seconds = new Map([
    ["vitest:backend:apps/backend/a.test.ts", 200],
    ["vitest:backend:apps/backend/b.test.ts", 150],
    ["vitest:contracts:apps/backend/c.test.ts", 100],
    ["vitest:ui:apps/ui/d.test.tsx", 5],
    ["vitest:ui:apps/ui/e.test.tsx", 5],
  ])
  const shards = shard([...seconds.keys(), "vitest:latency:x"], seconds, {})
  assert.deepEqual(Object.keys(shards), ["database", "node"])
  assert.deepEqual(
    shards.database.map((item) => item.seconds),
    [450],
  )
  assert.equal(shards.node.length, 1)
  // Long checks spread over today's shard count, and no more.
  const long = new Map(
    Array.from({ length: 30 }, (_, i) => [
      `vitest:backend:apps/backend/${i}.test.ts`,
      300,
    ]),
  )
  const spread = shard([...long.keys()], long, {})
  assert.equal(spread.database.length, profiles.database.maxShards)
  // Longest first to the least-loaded shard: the shards are balanced.
  const mixed = new Map(
    [500, 400, 300, 300, 200, 200, 100].map((value, i) => [
      `vitest:backend:apps/backend/m${i}.test.ts`,
      value,
    ]),
  )
  const balanced = shard([...mixed.keys()], mixed, {}).database
  assert.deepEqual(
    balanced.map((item) => item.seconds),
    [500, 500, 500, 500],
  )
  // Two long checks that fit the target in total, but not in one shard.
  const pair = new Map([
    ["vitest:backend:apps/backend/p.test.ts", 590],
    ["vitest:backend:apps/backend/q.test.ts", 20],
  ])
  assert.equal(shard([...pair.keys()], pair, {}).database.length, 2)
  // A check that alone is over the target gets no extra shards.
  const alone = new Map(
    [900, 100, 100, 100].map((value, i) => [
      `vitest:backend:apps/backend/r${i}.test.ts`,
      value,
    ]),
  )
  assert.deepEqual(
    shard([...alone.keys()], alone, {}).database.map((item) => item.seconds),
    [900, 300],
  )
  // A check without a trace duration or a file weight gets the median of
  // its traced lane.
  assert.equal(
    estimate("vitest:backend:apps/backend/new.test.ts", mixed, {}),
    300,
  )
  const many = new Map(
    Array.from({ length: 40 }, (_, i) => [
      `vitest:ui:apps/ui/${i}.test.tsx`,
      100,
    ]),
  )
  assert.equal(shard([...many.keys()], many, {}).node.length, 1)
  assert.equal(shardMinutes({ node: [{ ids: [], seconds: 60 }] }), 1.3)
  assert.equal(runsInOf("vitest:latency:x"), undefined)
  assert.deepEqual(runsInOf("policy:runners:scripts/ci/check-runners.mjs"), {
    job: "lint",
    profile: "project",
  })
  assert.deepEqual(runsInOf("storybook:required:x"), {
    job: "storybook-required",
    profile: "storybook",
  })
  assert.deepEqual(runsInOf("storybook:plays:x"), {
    job: "storybook-plays",
    profile: "storybook",
  })
  assert.deepEqual(runsInOf("storybook:visual:x"), {
    job: "storybook-visual",
    profile: "visual",
  })
  // A screenshot check counts 2 seconds, not the play time that the trace
  // holds for it.
  assert.equal(
    estimate(
      "storybook:visual:a#x",
      new Map([["storybook:visual:a#x", 0.2]]),
      {},
    ),
    2,
  )
  // Two short screenshot checks fit in one shard; the shards need the
  // Storybook build too. A selection of about 900 stories (2 seconds each)
  // takes 3 shards of the 10-minute target, under the 4 of a full run.
  assert.equal(
    shard(["storybook:visual:a#x", "storybook:visual:b#y"], new Map(), {})
      .visual.length,
    1,
  )
  assert.equal(
    shard(
      Array.from({ length: 900 }, (_, n) => `storybook:visual:a#s${n}`),
      new Map(
        Array.from({ length: 900 }, (_, n) => [`storybook:visual:a#s${n}`, 3]),
      ),
      {},
    ).visual.length,
    3,
  )
  assert.equal(
    shardMinutes({ visual: [{ ids: [], seconds: 60 }] }),
    Math.round(
      (profiles.visual.setupMinutes + 1 + storybookBuildMinutes) * 10,
    ) / 10,
  )
  assert.equal(
    estimate("vitest:backend:apps/backend/src/x.test.ts", new Map(), {
      backend: { "src/x.test.ts": 42 },
    }),
    42,
  )
  assert.equal(
    estimate("typecheck:ui:apps/ui/tsconfig.json", new Map(), {}),
    60,
  )
})

test("the toolchain record hashes each value and matches its schema", () => {
  const manifest = {
    checks: [
      { env: [{ name: "MODEL_PROVIDER", mode: "value" }] },
      { env: [{ name: "GITHUB_TOKEN", mode: "presence" }] },
    ],
  }
  const record = toolchain(
    manifest,
    { MODEL_PROVIDER: "openrouter", TZ: "UTC" },
    (tool) => (tool === "pnpm" ? "10.12.1" : undefined),
  )
  assert.deepEqual(Object.keys(record.env), [
    "GITHUB_TOKEN",
    "MODEL_PROVIDER",
    "NODE_OPTIONS",
    "TZ",
  ])
  assert.equal(record.env.GITHUB_TOKEN, "unset")
  assert.equal(record.env.MODEL_PROVIDER, hashed("openrouter"))
  assert.match(hashed("openrouter"), /^sha256:[0-9a-f]{16}$/)
  assert.ok(!JSON.stringify(record).includes("openrouter"))
  assert.equal(record.bun, undefined)
  assert.ok(["linux", "macos"].includes(record.os))
  assert.ok(["x86_64", "aarch64"].includes(record.arch))
  assert.deepEqual(schemaErrors(record, "toolchain.v1"), [])
  assert.notDeepEqual(
    schemaErrors({ ...record, env: { TZ: "UTC" } }, "toolchain.v1"),
    [],
  )
})

test("the toolchain record holds the version of each host program that a check declares", () => {
  const outputs = {
    "git --version": "git version 2.50.1 (Apple Git-155)\n",
    'go version -m "$(command -v zoekt-webserver)"':
      "/x/zoekt-webserver: go1.24.1\n\tpath\tgithub.com/sourcegraph/zoekt/cmd/zoekt-webserver\n\tmod\tgithub.com/sourcegraph/zoekt\tv0.0.0-20250925130127-596c362fcf13\th1:abc=\n",
  }
  const asked = []
  const record = toolchain(
    {
      checks: [
        { programs: ["git"] },
        { programs: ["git", "zoekt", "ast-grep"] },
      ],
    },
    {},
    (tool) => (tool === "pnpm" ? "10.12.1" : undefined),
    (command) => {
      asked.push(command)
      return outputs[command]
    },
  )
  // ast-grep is not installed, so it is absent and its checks get no key.
  assert.deepEqual(record.programs, {
    git: "2.50",
    zoekt: "v0.0.0-20250925130127-596c362fcf13",
  })
  assert.equal(asked.length, 3)
  assert.deepEqual(schemaErrors(record, "toolchain.v1"), [])
  assert.notDeepEqual(
    schemaErrors({ ...record, programs: { curl: "8.0.0" } }, "toolchain.v1"),
    [],
  )
  assert.equal(programVersion("ast-grep", "ast-grep 0.45.0\n"), "0.45.0")
  assert.equal(programVersion("git", "no version"), undefined)
  assert.equal(
    programVersion("container-platform", "linux-arm64\n"),
    "linux-arm64",
  )
  assert.equal(programVersion("container-platform", ""), undefined)
  assert.throws(
    () => toolchain({ checks: [{ programs: ["curl"] }] }, {}, () => "1"),
    /unknown program curl/,
  )
  const none = toolchain(
    { checks: [{}] },
    {},
    () => "1",
    () => "",
  )
  assert.equal(none.programs, undefined)
})

test("a selection record of the factory format matches its schema", () => {
  assert.deepEqual(schemaErrors(selection(), "selection.v1"), [])
  const bad = selection()
  bad.cache.hits[0].source = "s3"
  assert.match(schemaErrors(bad, "selection.v1")[0], /source: is not one of/)
  assert.match(
    schemaErrors(
      { ...selection(), selected: [{ id: "x" }] },
      "selection.v1",
    )[0],
    /has no lane/,
  )
})

test("a Vitest suite gives one result record", () => {
  const suite = (statuses) => ({
    startTime: 10,
    endTime: 30,
    message: "",
    assertionResults: statuses.map((status, i) => ({
      fullName: `case ${i}`,
      status,
      duration: 1,
    })),
  })
  assert.equal(suiteRecord("a", suite(["passed", "pending"])).status, "passed")
  assert.equal(suiteRecord("a", suite(["passed", "failed"])).status, "failed")
  assert.equal(suiteRecord("a", suite(["skipped"])).status, "skipped")
  assert.equal(suiteRecord("a", undefined).status, "error")
  assert.equal(suiteRecord("a", undefined).origin, "runner")
  // A suite that threw at load is in the report: its fault, so no origin.
  const loadError = { ...suite([]), message: "Cannot find module" }
  assert.equal(suiteRecord("a", loadError).status, "error")
  assert.equal(suiteRecord("a", loadError).origin, undefined)
  assert.equal(suiteRecord("a", suite(["passed"])).durationMs, 20)
  assert.deepEqual(
    schemaErrors(
      { schemaVersion: 1, ...suiteRecord("a", suite(["failed"])) },
      "result.v1",
    ),
    [],
  )
})

test("the CLI writes the decision files from artifacts", () => {
  const directory = inputs({
    "mode.json": { mode: "select", reason: "shadow" },
    "selection.json": selection(),
  })
  const results = join(directory, "results", "test-results-backend-1")
  mkdirSync(results, { recursive: true })
  writeFileSync(
    join(results, "records.ndjson"),
    `${JSON.stringify({ schemaVersion: 1, id: "vitest:backend:apps/backend/src/b.test.ts", status: "failed", durationMs: 1, cases: [] })}\n`,
  )
  writeFileSync(join(directory, "needs.json"), JSON.stringify(needs()))
  writeFileSync(join(directory, "config.json"), JSON.stringify(pinned))
  const out = join(directory, "out")
  const run = spawnSync(
    process.execPath,
    [
      join(root, "scripts/checks/gate.mjs"),
      "decide",
      "--config",
      join(directory, "config.json"),
      "--inputs",
      directory,
      "--results",
      join(directory, "results"),
      "--needs",
      join(directory, "needs.json"),
      "--out",
      out,
    ],
    { encoding: "utf8", env: { PATH: process.env.PATH } },
  )
  assert.equal(run.status, 0, run.stderr)
  const decision = JSON.parse(readFileSync(join(out, "decision.json"), "utf8"))
  assert.equal(decision.gatedRun.verdict, "fail")
  assert.ok(
    readFileSync(join(out, "summary.md"), "utf8").includes(
      "## Merge gate (shadow)",
    ),
  )
  // The merge gate posts no PR comment: the job summary is the report.
  assert.ok(!existsSync(join(out, "comment.md")))
})

test("a critic with no stored verdict fails the gate, and the summary links each verdict", () => {
  const verdict = {
    commit: sha(7),
    createdAt: "2026-11-04T10:00:00Z",
    source: "agent",
  }
  const record = (status) => ({
    pr: "o/r#1",
    head: sha(8),
    critics: [
      {
        critic: "critic:spec",
        status: "carried",
        reason: "2 passes",
        verdicts: [verdict],
      },
      {
        critic: "critic:security",
        status,
        reason:
          "1 of 1 diffs have no stored verdict; run `factory check` on the branch head",
        verdicts: [],
      },
    ],
  })
  const decideWith = (mode, files) => {
    const directory = inputs({
      "mode.json": { mode: "select", reason: "shadow" },
      "selection.json": selection(),
      ...files,
    })
    const passing = Object.fromEntries(
      Object.keys(needs()).map((name) => [name, "success"]),
    )
    writeFileSync(join(directory, "needs.json"), JSON.stringify(passing))
    writeFileSync(
      join(directory, "config.json"),
      JSON.stringify({ ...pinned, mode }),
    )
    const out = join(directory, "out")
    const run = spawnSync(
      process.execPath,
      [
        join(root, "scripts/checks/gate.mjs"),
        "decide",
        "--config",
        join(directory, "config.json"),
        "--inputs",
        directory,
        "--results",
        join(directory, "results"),
        "--needs",
        join(directory, "needs.json"),
        "--out",
        out,
      ],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GITHUB_SERVER_URL: "https://github.com",
          GITHUB_REPOSITORY: "o/r",
        },
      },
    )
    return {
      status: run.status,
      stderr: run.stderr,
      summary: readFileSync(join(out, "summary.md"), "utf8"),
    }
  }
  const missing = decideWith("gate", {
    "critics.json": record("missing"),
  })
  assert.equal(missing.status, 1, missing.stderr)
  assert.ok(missing.summary.includes("#### Review critics"))
  assert.ok(
    missing.summary.includes(
      `[${sha(7).slice(0, 7)}](https://github.com/o/r/commit/${sha(7)})`,
    ),
  )
  assert.ok(missing.summary.includes("Fix: run `factory check` on the PR head"))
  // Shadow mode only reports it; a gate whose critics all have a verdict passes.
  assert.equal(
    decideWith("shadow", { "critics.json": record("missing") }).status,
    0,
  )
  assert.equal(
    decideWith("gate", { "critics.json": record("not-applicable") }).status,
    0,
  )
})

test("the summary stays under the size limit of a GitHub job summary, and a cut ends at a line", () => {
  // 100 critics with a section of about 14 KB each: about 1.4 MB of text.
  // Each line holds a two-byte character, so a cut by bytes can split one.
  const section = Array.from({ length: 1000 }, (_, n) => `| é${n} | x |`).join(
    "\n",
  )
  const directory = inputs({
    "mode.json": { mode: "select", reason: "shadow" },
    "selection.json": selection(),
    "critics.json": {
      critics: Array.from({ length: 100 }, (_, n) => ({
        critic: `critic:c${n}`,
        status: "carried",
        reason: "r",
        section,
      })),
    },
  })
  writeFileSync(join(directory, "needs.json"), JSON.stringify(needs()))
  writeFileSync(join(directory, "config.json"), JSON.stringify(pinned))
  const out = join(directory, "out")
  const run = spawnSync(
    process.execPath,
    [
      join(root, "scripts/checks/gate.mjs"),
      "decide",
      "--config",
      join(directory, "config.json"),
      "--inputs",
      directory,
      "--results",
      join(directory, "results"),
      "--needs",
      join(directory, "needs.json"),
      "--out",
      out,
    ],
    { encoding: "utf8", env: { PATH: process.env.PATH } },
  )
  assert.equal(run.status, 0, run.stderr)
  const bytes = readFileSync(join(out, "summary.md"))
  // GitHub refuses a step summary over 1 MiB.
  assert.ok(bytes.length <= 1000 * 1024, `${bytes.length} bytes`)
  const text = bytes.toString("utf8")
  assert.ok(!text.includes("\uFFFD"), "no split character")
  assert.match(text, /\n\nThe summary is cut at the size limit of GitHub/)
  assert.match(text, /`decision\.json` in the artifact `merge-gate-decision`/)
})

test("a same-repo PR whose critics were not checked fails the gate with the cause; a fork PR does not", () => {
  const directory = inputs({})
  writeFileSync(
    join(directory, "critics-cause.txt"),
    "factory review gate failed with exit code 2\n",
  )
  const checked = critics(directory)
  assert.deepEqual(checked.missing, [])
  assert.equal(checked.checked, false)
  assert.equal(criticsFail(checked), true)
  const text = criticsText(checked)
  assert.ok(
    text.includes(
      "Not checked: `factory review gate failed with exit code 2`.",
    ),
  )
  assert.ok(text.includes("the gate fails"))
  const skipped = critics(inputs({}), {
    needs: { "merge-gate-critics": { result: "skipped" } },
  })
  assert.equal(skipped.cause, "the critics job (skipped) uploaded no record")
  assert.equal(criticsFail(skipped), true)
  // The record downloads only by the id that the critics job gives: a job
  // without the id (a failed upload) has no record, whatever its result.
  const noId = critics(inputs({}), {
    needs: { "merge-gate-critics": { result: "success", outputs: {} } },
  })
  assert.equal(noId.cause, "the critics job (success) uploaded no record")
  assert.equal(criticsFail(noId), true)
  const lost = critics(inputs({}), {
    needs: {
      "merge-gate-critics": {
        result: "success",
        outputs: { "artifact-id": "123" },
      },
    },
  })
  assert.equal(lost.cause, "the critics record (artifact 123) did not download")
  assert.equal(criticsFail(lost), true)
  // An empty list or an unknown status never passes.
  const empty = critics(inputs({ "critics.json": { critics: [] } }))
  assert.equal(empty.cause, "the critics record lists no critics")
  assert.equal(criticsFail(empty), true)
  const unknown = critics(
    inputs({
      "critics.json": {
        critics: [{ critic: "critic:spec", status: "stale" }],
      },
    }),
  )
  assert.deepEqual(unknown.missing, ["critic:spec"])
  const fork = critics(inputs({}), { fork: true })
  assert.equal(criticsFail(fork), false)
  assert.ok(criticsText(fork).includes("a fork PR gets no role"))
})

test("the critics section says that the gate proves an attested review, not a sound one", () => {
  const directory = inputs({
    "critics.json": {
      head: sha(8),
      critics: [
        { critic: "critic:spec", status: "carried", reason: "1 passes" },
      ],
    },
  })
  const text = criticsText(critics(directory))
  assert.ok(text.includes("an agent recorded a review of these hunks"))
  assert.ok(text.includes("open CTO decision"))
})

test("each override of a visual verdict shows its reason, writer and commit; none is silent", () => {
  const reason =
    "The ticket asks for the shorter label | the model reads the new label as `cut` text, and this reason is longer than two hundred characters so that the table cut would hide its end if the comment used it."
  const directory = inputs({
    "critics.json": {
      head: sha(8),
      critics: [
        {
          critic: "critic:visual",
          status: "carried",
          reason:
            "0 passes and 1 units decided by a dispute (1 overridden by the implementer with a reason)",
          overrides: [
            {
              finding: "f:0123abcd",
              path: "ui/screenshots/Card.Main.desktop.screenshot.png",
              reason,
              commit: sha(9),
              writer: "a".repeat(64),
            },
            {
              finding: "f:4567cdef",
              path: "ui/screenshots/Card.Other.desktop.screenshot.png",
              reason: `${"x".repeat(280)} | a | b`,
              commit: "not a commit",
              writer: "someone@example.com",
            },
          ],
        },
      ],
    },
  })
  const text = criticsText(critics(directory), "https://github.com/o/r")
  assert.ok(text.includes("Overridden verdicts: 2"), text)
  assert.ok(text.includes("`f:0123abcd`"), text)
  assert.ok(
    text.includes("`ui/screenshots/Card.Main.desktop.screenshot.png`"),
    text,
  )
  assert.ok(text.includes(`by writer \`${"a".repeat(64)}\``), text)
  // A writer or a commit of another shape never reaches the summary.
  assert.ok(!text.includes("someone@example.com"), text)
  assert.ok(text.includes("by writer `unknown` at `unknown`"), text)
  // A reason at the limit, with pipes, shows in full. A list item is not a
  // table cell, so its pipes stay as they are.
  assert.ok(text.includes(`${"x".repeat(280)} | a | b\``), text)
  assert.ok(text.includes(`(https://github.com/o/r/commit/${sha(9)})`), text)
  // The full reason, with no backtick that ends the span.
  assert.ok(text.includes(reason.replace(/`/g, "'")), text)
  const plain = criticsText(
    critics(
      inputs({
        "critics.json": {
          head: sha(8),
          critics: [
            { critic: "critic:spec", status: "carried", reason: "1 passes" },
          ],
        },
      }),
    ),
  )
  assert.ok(!plain.includes("Overridden verdicts"), plain)
})

test("the summary reads the JSON of `factory review gate --json`: each override and each raised limit", () => {
  // The output of the factory binary, from the factory CLI test
  // `the_gate_json_of_the_binary_names_each_override_and_raised_limit`
  // (run it with `--nocapture`). A change of the factory shape fails here.
  const gate = JSON.parse(
    readFileSync(
      join(root, "scripts/tests/fixtures/factory/review-gate-overrides.json"),
      "utf8",
    ),
  )
  const visual = gate.critics.find(
    (critic) => critic.critic === "critic:visual",
  )
  const [override] = visual.overrides
  const [raise] = visual.limitRaises
  // The fixture has a long reason with a pipe and an emoji.
  assert.ok(override.reason.includes("|") && override.reason.includes("🙂"))
  const text = criticsText(
    critics(inputs({ "critics.json": gate })),
    "https://github.com/o/r",
  )
  assert.ok(text.includes("Overridden verdicts: 1"), text)
  assert.ok(text.includes(`by writer \`${override.writer}\``), text)
  assert.ok(
    text.includes(`(https://github.com/o/r/commit/${override.commit})`),
    text,
  )
  // The full reason: not cut, its pipe as it is, its emoji kept.
  assert.ok(text.includes(`: \`${override.reason}\``), text)
  // Each raised spend limit shows, with its writer and its commit.
  assert.ok(text.includes("Raised spend limits: 1"), text)
  assert.ok(
    text.includes(
      `- \`critic:visual\` limit $7.50, set by writer \`${raise.writer}\` at [${raise.commit.slice(0, 7)}](https://github.com/o/r/commit/${raise.commit})`,
    ),
    text,
  )
  // A table cell still escapes a pipe.
  const piped = criticsText(
    critics(
      inputs({
        "critics.json": {
          critics: [
            { critic: "critic:spec", status: "carried", reason: "a | b" },
          ],
        },
      }),
    ),
  )
  assert.ok(piped.includes("`a \\| b`"), piped)
})

test("the critics job projection keeps each override and raised limit for the summary", () => {
  // The same jq filter as the critics job in ci.yaml, on the output of the
  // factory binary.
  const workflow = readFileSync(join(root, ".github/workflows/ci.yaml"), "utf8")
  const [, filter] = workflow.match(/jq -c '(\{critics: [^']+)'/) ?? []
  assert.ok(filter, "the critics job has no jq projection")
  const fixture = join(
    root,
    "scripts/tests/fixtures/factory/review-gate-overrides.json",
  )
  const projected = spawnSync("jq", ["-c", filter, fixture], {
    encoding: "utf8",
  })
  assert.equal(projected.status, 0, projected.stderr)
  const record = JSON.parse(projected.stdout)
  // The projection drops what gate.mjs does not read.
  assert.ok(!projected.stdout.includes("disputes"), projected.stdout)
  const gate = JSON.parse(readFileSync(fixture, "utf8"))
  const visual = gate.critics.find(
    (critic) => critic.critic === "critic:visual",
  )
  const text = criticsText(
    critics(inputs({ "critics.json": record })),
    "https://github.com/o/r",
  )
  assert.ok(text.includes("Overridden verdicts: 1"), text)
  for (const override of visual.overrides)
    assert.ok(
      text.includes(
        `- \`critic:visual\` \`${override.finding}\` on \`${override.path}\`, by writer \`${override.writer}\` at [${override.commit.slice(0, 7)}](https://github.com/o/r/commit/${override.commit}): \`${override.reason}\``,
      ),
      text,
    )
  assert.ok(text.includes("Raised spend limits: 1"), text)
  for (const raise of visual.limitRaises)
    assert.ok(
      text.includes(
        `- \`critic:visual\` limit $${raise.limitUsd.toFixed(2)}, set by writer \`${raise.writer}\` at [${raise.commit.slice(0, 7)}](https://github.com/o/r/commit/${raise.commit})`,
      ),
      text,
    )
})

test("the summary includes the screenshots section that the factory makes for a command critic", () => {
  // The output of the factory binary, from the factory CLI test
  // `the_gate_json_of_a_command_critic_holds_the_section_of_its_changed_images`
  // (run it with `--nocapture`), through the jq filter of the critics job.
  const workflow = readFileSync(join(root, ".github/workflows/ci.yaml"), "utf8")
  const [, filter] = workflow.match(/jq -c '(\{critics: [^']+)'/) ?? []
  const fixture = join(
    root,
    "scripts/tests/fixtures/factory/review-gate-section.json",
  )
  const projected = spawnSync("jq", ["-c", filter, fixture], {
    encoding: "utf8",
  })
  assert.equal(projected.status, 0, projected.stderr)
  const record = JSON.parse(projected.stdout)
  const { section } = JSON.parse(readFileSync(fixture, "utf8")).critics.find(
    (critic) => critic.critic === "critic:visual",
  )
  assert.match(section, /^Changed screenshots: 2\./)
  // A model critic has no section, so the projection adds none.
  assert.equal(
    record.critics.find((critic) => critic.critic === "critic:spec").section,
    undefined,
  )
  const text = criticsText(critics(inputs({ "critics.json": record })))
  assert.ok(text.includes(`##### \`critic:visual\`\n\n${section}`), text)
  // A section that is not text never reaches the summary.
  const odd = criticsText(
    critics(
      inputs({
        "critics.json": {
          critics: [
            {
              critic: "critic:visual",
              status: "missing",
              reason: "r",
              section: { text: "x" },
            },
          ],
        },
      }),
    ),
  )
  assert.ok(!odd.includes("#####"), odd)
  // A long section with no line break is cut at the bound all the same.
  const long = criticsText(
    critics(
      inputs({
        "critics.json": {
          critics: [
            {
              critic: "critic:visual",
              status: "missing",
              reason: "r",
              section: "x".repeat(30000),
            },
          ],
        },
      }),
    ),
  )
  assert.ok(long.includes(`${"x".repeat(25000)}\n\nThe section is cut`), "cut")
  assert.ok(!long.includes("x".repeat(25001)), "bound")
})

test("a raised limit of another shape never reaches the summary", () => {
  const text = criticsText(
    critics(
      inputs({
        "critics.json": {
          critics: [
            {
              critic: "critic:visual",
              status: "carried",
              reason: "1 passes",
              limitRaises: [
                {
                  limitUsd: "lots",
                  writer: "someone@example.com",
                  commit: "not a commit",
                },
              ],
            },
          ],
        },
      }),
    ),
  )
  assert.ok(text.includes("Raised spend limits: 1"), text)
  assert.ok(!text.includes("someone@example.com"), text)
  assert.ok(!text.includes("lots"), text)
  assert.ok(
    text.includes("limit `unknown`, set by writer `unknown` at `unknown`"),
    text,
  )
})

test("a lint or policy check takes the result of its record, not of a step of the Lint and format job", () => {
  // The agent hit of oxlint is accepted, so make it run: no agent results.
  const run = (lint, conclusion = "success") =>
    shadow({
      config: { ...pinned, acceptAgentResults: false },
      inputs: inputs({
        "mode.json": { mode: "select", reason: "shadow" },
        "selection.json": selection(),
      }),
      records: [
        ...records.map((record) => ({ ...record, status: "passed" })),
        ...lint,
      ],
      needs: needs({ "test-shards": "success", test: "success" }),
      jobs: {
        jobs: [
          {
            name: "Lint and format",
            started_at: "2026-10-27T10:00:00Z",
            completed_at: "2026-10-27T10:01:00Z",
            steps: [{ name: "Run pnpm lint", conclusion }],
          },
        ],
      },
      run: {},
    })
  const oxlint = (decision) =>
    decision.ran.find(({ id }) => id === "lint:oxlint:.oxlintrc.json").result
  const failed = run([{ id: "lint:oxlint:.oxlintrc.json", status: "failed" }])
  assert.equal(oxlint(failed), "failed")
  assert.equal(failed.gatedRun.verdict, "fail")
  const { unverified: _, ...recall } = failed.metrics.recall
  assert.deepEqual(recall, { failed: 1, ran: 1, escaped: [] })
  const passed = run([{ id: "lint:oxlint:.oxlintrc.json", status: "passed" }])
  assert.equal(oxlint(passed), "passed")
  assert.equal(passed.gatedRun.verdict, "pass")
  // A step result is not a check result.
  assert.match(oxlint(run([], "failure")), /^missing result \(job lint: /)
})

// The critics job redacts the stderr of factory review gate with sed before
// it reaches the log or the cause file. gate.mjs shows the cause as it is.
test("the critics cause and the log of factory review gate hold no URL or credential", () => {
  const ci = readFileSync(join(root, ".github/workflows/ci.yaml"), "utf8")
  const fn = /^ {10}redact\(\) \{\n[\s\S]*?^ {10}\}$/m.exec(ci)?.[0]
  assert.ok(fn, "the redact function of the critics job")
  // The LLM job redacts the stderr of the selector with the same function.
  const copies = [
    ...ci.matchAll(/^ {10}redact\(\) \{\n[\s\S]*?^ {10}\}$/gm),
  ].map((match) => match[0])
  assert.equal(copies.length, 2, "the critics job and the LLM job")
  assert.ok(
    copies.every((copy) => copy === fn),
    "both copies are equal",
  )
  const redact = (text) => {
    const run = spawnSync("bash", ["-c", `${fn}\nredact`], {
      input: `${text}\n`,
      encoding: "utf8",
    })
    assert.equal(run.status, 0, run.stderr)
    return run.stdout.replace(/\n$/, "")
  }
  const line =
    "error: GET https://bucket.s3.amazonaws.com/x?X-Amz-Signature=abc failed; Bearer abc.def AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG ghp_0123456789abcdefghijklmnopqrstuvwxyzAB AKIAIOSFODNN7EXAMPLE id 0123456789abcdef0123456789abcdef01"
  const clean = redact(line)
  for (const leak of [
    "https://",
    "amazonaws",
    "abc.def",
    "wJalrXUtnFEMI",
    "ghp_",
    "AKIAIOSFODNN7EXAMPLE",
    "0123456789abcdef0123456789abcdef01",
  ])
    assert.ok(!clean.includes(leak), `${leak}: ${clean}`)
  assert.ok(clean.startsWith("error: GET [REDACTED-URL] failed;"), clean)
  for (const plain of [
    "the store failed: AccessDenied",
    "plain text, a path src/a.ts:12",
  ])
    assert.equal(redact(plain), plain)
  const json = redact(
    '{"token":"abc123","password": "made up, pass", "secret":"a\\"b c"} Authorization: Basic dXNlcjpwYXNz',
  )
  for (const leak of ["abc123", "made", "up, pass", "b c", "dXNlcjpwYXNz"])
    assert.ok(!json.includes(leak), `${leak}: ${json}`)
  for (const sample of [
    "{'password': 'made up pass'} x",
    '{"password":"made up https://example.com/x"}',
    '{"password":"made up pass',
    "a\npassword: 'made up https://x\nnext line",
    '{"password":"made up \\"pass',
    '{"password":"made up\\',
    '{"token":"abc123","password": "made-up!pass", "key":1}',
    '{"password":"made up https://example.com/x","token": "Bearer a b"} y',
  ])
    assert.ok(!redact(sample).includes("made"), redact(sample))
  const tokens = redact(
    "token xyz and password=hunter2 sk-abc123 eyJhbGciOi.x.y",
  )
  for (const leak of ["xyz", "hunter2", "sk-abc123", "eyJhbGciOi"])
    assert.ok(!tokens.includes(leak), `${leak}: ${tokens}`)
})

// The critics job fails after its upload when a critic has no verdict, so that
// `gh run rerun --failed` runs the lookup again with the Merge gate job (a
// rerun of only the Merge gate job reads the old record).
test("the critics job fails on a critic that gate.mjs counts as missing, and on a lookup that did not run", () => {
  const workflow = parseYaml(
    readFileSync(join(root, ".github/workflows/ci.yaml"), "utf8"),
  )
  const last = workflow.jobs["merge-gate-critics"].steps.at(-1)
  assert.equal(last.name, "Fail when a critic has no verdict")
  assert.equal(last.if, undefined, "it runs only after a successful upload")
  const exit = (files) => {
    const dir = mkdtempSync(join(tmpdir(), "critics-job-"))
    mkdirSync(join(dir, "out"))
    for (const [name, text] of Object.entries(files))
      writeFileSync(join(dir, "out", name), text)
    return spawnSync("bash", ["-e", "-c", last.run], {
      env: { ...process.env, RUNNER_TEMP: dir },
      encoding: "utf8",
    }).status
  }
  for (const statuses of [
    [],
    ["carried", "not-applicable"],
    ["carried", "missing"],
    ["carried", "held"],
  ]) {
    const record = {
      critics: statuses.map((status, index) => ({
        critic: `critic:${index}`,
        status,
      })),
    }
    assert.equal(
      exit({ "critics.json": JSON.stringify(record) }) === 0,
      !criticsFail(critics(inputs({ "critics.json": record }))),
      statuses.join(" "),
    )
  }
  assert.notEqual(
    exit({ "critics-cause.txt": "the critics lookup did not finish" }),
    0,
  )
  assert.notEqual(exit({}), 0)
})

// The critics job can start before the agent's `factory check` of the head
// stores the verdicts: the lookup waits for them (CTX-1532), inside the
// timeouts of its step and its job.
test("the critics lookup waits 15 minutes for a missing verdict, inside its timeouts", () => {
  const workflow = parseYaml(
    readFileSync(join(root, ".github/workflows/ci.yaml"), "utf8"),
  )
  const job = workflow.jobs["merge-gate-critics"]
  const lookup = job.steps.find(
    (step) => step.name === "Look up the review critics",
  )
  assert.match(lookup.run, /factory" review gate [^\n]*\\\n[^\n]*--wait 900 /)
  assert.ok(
    lookup["timeout-minutes"] * 60 >= 900 + 20 * 60,
    "20 minutes for the lookups",
  )
  assert.ok(job["timeout-minutes"] > lookup["timeout-minutes"])
  assert.ok(
    lookup.run.includes(
      `did not finish in ${lookup["timeout-minutes"]} minutes`,
    ),
  )
})
