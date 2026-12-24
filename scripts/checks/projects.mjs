import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { parse as parseYaml } from "yaml"

import { manifests } from "../ci/check-pins.mjs"
import { images } from "../ci/deploy-images.mjs"
import { logFile, loggedAsync, withSlot } from "./log.mjs"
import { uiBundledImports } from "./ui-bundled-imports.mjs"

// The project-level checks: typecheck (one for each project of
// scripts/ci/projects.json), lint (oxlint, oxfmt, knip), the policy
// scripts of the CI lint job, the tests of the CI scripts, the builds (each
// production image and each package of the CI build jobs), and the cargo
// check of each Rust package under packages/. Each one runs a
// fixed command over a whole project, so it has no trace. Its inputs are the
// files that it reads, approximated with whole directories: a change anywhere
// in them selects it.

const root = fileURLToPath(new URL("../../", import.meta.url))
const shared = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".node-version",
  "scripts/checks/projects.mjs",
]
const node = (script, ...args) => [process.execPath, script, ...args]
const pnpm = (...args) => ["pnpm", ...args]

const code = ["apps/**", "packages/**"]

// The files that can change the result of the parity harness of scip-tsrs.
const scipTsrsParityInputs = [
  "packages/scip-tsrs/src/**",
  "packages/scip-tsrs/bench/**",
  "packages/scip-tsrs/Cargo.toml",
  "packages/scip-tsrs/Cargo.lock",
  "packages/scip-tsrs/rust-toolchain.toml",
  "packages/scip-tsrs/scip-cli.txt",
  "packages/scip-tsrs/scripts/install-scip.sh",
  "packages/scip-diff/src/**",
  "packages/scip-diff/Cargo.toml",
  "packages/scip-diff/Cargo.lock",
  "packages/scip-diff/rust-toolchain.toml",
]

// The directories of the ops packages of the workspace (cost-telemetry).
const opsPackages = () =>
  parseYaml(
    readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"),
  ).packages.filter((directory) => directory.startsWith("ops/"))

// The directory of each Cargo package under packages/ (the cargo checks and
// the cargo prerequisite).
export const cargoPackages = () =>
  readdirSync(join(root, "packages"))
    .filter((name) => existsSync(join(root, "packages", name, "Cargo.toml")))
    .map((name) => `packages/${name}`)

// The files above a package folder that Cargo reads: the `.cargo/`
// configuration folder and a workspace `Cargo.toml` with its `Cargo.lock`, in
// each folder up to the repo root. A change to one selects the checks of the
// package. None of them exists now, and the crate age check fails when one is
// tracked.
const cargoAncestorInputs = (directory) =>
  directory
    .split("/")
    .flatMap((_, index, parts) =>
      [".cargo/**", "Cargo.toml", "Cargo.lock"].map((name) =>
        [...parts.slice(0, index), name].join("/"),
      ),
    )

// What the image `name` copies, from the table of the deploy workflow
// (scripts/ci/deploy-images.mjs): the test ci-deploy-images compares it with
// the Dockerfile.
const imageInputs = (name) =>
  images
    .find(({ image }) => image === name)
    .inputs.map((path) =>
      // The base code lists the tree of a PR (Merge gate base listing), in
      // which a path of this table can be gone.
      statSync(join(root, path), { throwIfNoEntry: false })?.isDirectory()
        ? `${path}/**`
        : path,
    )

// The Dockerfiles and the .dockerignore of the deploy and preview images:
// the tests ci-deploy-images and ci-preview-images check them against their
// inputs (scripts/ci/deploy-images.mjs).
const imageBuildFiles = [
  ".dockerignore",
  "apps/backend/Dockerfile",
  "apps/backend/Dockerfile.worker",
  "apps/ui/Dockerfile",
  "apps/codesearch/Dockerfile",
]

// Each check: lane, file (the config or script that defines it), root,
// inputs and the commands to run.
const definitions = () => [
  ...JSON.parse(
    readFileSync(join(root, "scripts/ci/projects.json"), "utf8"),
  ).map(({ name, project }) => {
    const directory = project.replace(/\/tsconfig\.json$/, "")
    const diagnostics = `scripts/ci/diagnostics/${name}.json`
    return {
      family: "typecheck",
      lane: name,
      file: project,
      root: directory,
      inputs: [
        ...shared,
        "tsconfig.json",
        `${directory}/**`,
        ...({
          // The directories that a typecheck reads, other than its own.
          // The backend and codesearch import the repo-root shared/ directory.
          // Backend contract tests import the codesearch source.
          backend: [
            "shared/**",
            "apps/codesearch/src/**",
            "packages/cli/src/checks/**",
            "packages/cli/package.json",
          ],
          codesearch: ["shared/**"],
          // apps/ui/tsconfig.json maps paths into the backend source (the RPC
          // types), and that source imports shared/.
          ui: ["apps/backend/src/**", "shared/**"],
          "self-host": [
            "packages/aws-cdk/**",
            "packages/cli/src/checks/**",
            "packages/cli/package.json",
          ],
          // The remark plugin of the runbook imports the CLI's questions.
          docs: ["packages/cli/src/aws/questions.json"],
        }[name] ?? []),
        diagnostics,
        "scripts/ci/projects.json",
        "scripts/ci/typecheck.mjs",
        "scripts/ci/check-allowlist-history.mjs",
      ],
      // `bun check` is the checker, so a result key holds the Bun version.
      programs: ["bun"],
      prerequisites: [
        "bun",
        ...({
          "self-host": ["aws-cdk-build"],
          docs: ["docs-mdx"],
        }[name] ?? []),
      ],
      commands: [
        node("scripts/ci/check-allowlist-history.mjs", diagnostics),
        node("scripts/ci/typecheck.mjs", project, diagnostics),
      ],
    }
  }),
  {
    family: "lint",
    lane: "oxlint",
    file: ".oxlintrc.json",
    root: "",
    inputs: [...shared, ".oxlintrc.json", ...code],
    commands: [pnpm("lint")],
  },
  {
    family: "lint",
    lane: "format",
    file: ".oxfmtrc.json",
    root: "",
    inputs: [...shared, ".oxfmtrc.json", ...code],
    commands: [pnpm("format:check")],
  },
  {
    family: "lint",
    lane: "knip",
    file: "knip.json",
    root: "",
    inputs: [
      ...shared,
      "knip.json",
      ...code,
      "examples/**",
      "scripts/**",
      ".github/**",
    ],
    commands: [pnpm("knip")],
  },
  ...[
    // The test policy compares the tests with a pinned commit; the script
    // fetches it.
    ["test-policy", ["apps/**", "packages/**", "scripts/ci/**"]],
    [
      "agent-harness",
      [
        "AGENTS.md",
        "apps/**",
        "packages/**",
        ".agents/**",
        ".claude/**",
        ".codex/**",
        ".cursor/**",
        ".mcp.json",
        "opencode.json",
      ],
    ],
    ["workflow-credentials", [".github/**"]],
    ["secret-jobs", [".github/**", "scripts/**"]],
    ["runners", [".github/**"]],
    ["workflow-inputs", [".github/**"]],
    ["ci-jobs", [".github/workflows/**", "scripts/**"]],
    ["ui-motion", ["apps/ui/src/**"]],
    ["story-play-timing", ["apps/ui/src/**"]],
    [
      "page-stories",
      [
        "apps/ui/src/**",
        "apps/ui/.storybook/check-modules.mjs",
        "packages/visual-review/src/story-tags.ts",
        "scripts/ci/page-story-exemptions.json",
      ],
      "Catches a route with no page story and no exemption, or a page story that names a route that does not exist. Run it when a route or a story under apps/ui/src changes; never for a change outside it.",
    ],
    [
      "story-review",
      [
        "apps/ui/src/**",
        "apps/ui/.storybook/check-modules.mjs",
        "packages/visual-review/src/story-tags.ts",
      ],
      "Catches a story with no review kind (page or component) or no purpose sentence for the visual critic. Run it when a story under apps/ui/src changes; never for a change outside it.",
    ],
    [
      "story-format",
      [
        "apps/ui/src/**",
        "apps/ui/.storybook/check-modules.mjs",
        "packages/visual-review/src/story-tags.ts",
      ],
      "Catches a CSF 3 story file and a story file that sets parameters.msw. Run it when a story under apps/ui/src changes; never for a change outside it.",
    ],
    [
      "component-descriptions",
      ["apps/ui/src/**", "scripts/ci/component-descriptions-allowlist.json"],
      "Catches an exported React component under apps/ui/src with no JSDoc description that the allowlist does not have, and an allowlist entry that is no longer necessary. Run it when a .tsx file under apps/ui/src or the allowlist changes; never for a change outside them.",
    ],
    [
      "product-components",
      // knip reads the knip.json entries and the apps/ui sources; the script
      // runs the knip of the lockfile.
      ["knip.json", "apps/ui/**"],
      "Catches a React component under apps/ui/src that only a story or a test renders, so that no product page shows it. Run it when a file under apps/ui or knip.json changes; never for a change outside them.",
    ],
    [
      "storybook-globals",
      ["apps/ui/.storybook/**"],
      "Catches a mock or a wrapper above the story file: MSW handlers in the Storybook preview, or a global decorator that is not an opt-in. Run it when a file under apps/ui/.storybook changes; never for a change outside it.",
    ],
    [
      "duplicate-screenshots",
      [
        "apps/ui/src/**",
        "apps/ui/.storybook/check-modules.mjs",
        "scripts/checks/visual.mjs",
      ],
      "Catches two stories whose committed screenshots have the same pixels, so one UI state has two stories. Run it when a story or a baseline under apps/ui/src changes; never for a change outside it.",
    ],
    [
      "claude-plugin",
      ["plugins/**", ".claude-plugin/**", "scripts/ci/claude-cli/**"],
    ],
    [
      "adr",
      [".ai/memory/decisions/**"],
      "Catches an ADR file that the decisions index does not list. Run it when a file under .ai/memory/decisions changes; never for a change outside it.",
    ],
    [
      "module-scope-values",
      // .gitignore decides which untracked files the check reads.
      ["apps/**", "packages/**", "scripts/**", ".gitignore"],
      "Catches a new module-scope string or number constant that the file reads once, which AGENTS.md says to inline. Run it when app, package, or script source changes; never for a change only to tests or docs.",
    ],
    ["visual-container", ["scripts/ci/visual-container.json"]],
    [
      "docs-links",
      ["apps/**", "packages/**", "plugins/**", "examples/**", "README.md"],
    ],
    [
      "cargo-lock-age",
      // The check reads each tracked Cargo.lock, and the manifests of its
      // package and of the path dependencies in the package folder. It asks
      // crates.io for each crate that a change adds. A pass stays true: a
      // crate only gets older. A test keeps this list equal to the folders
      // of the tracked Cargo.lock files. A new Cargo.lock or Cargo.toml in
      // any folder also selects the check before the merge.
      [
        ...new Set([
          ...["apps/backend/converter", ...cargoPackages()].flatMap(
            (directory) => [
              `${directory}/**`,
              ...cargoAncestorInputs(directory),
            ],
          ),
          "**/Cargo.lock",
          "**/Cargo.toml",
        ]),
      ],
      "Catches a crate version that a change adds to a Cargo.lock and that is on crates.io for less than 7 days, a crate that does not come from crates.io, and a path in a Cargo.toml outside its package. Run it when a file of a Cargo package changes; never for a change outside them.",
    ],
    [
      "release-assets-age",
      ["apps/codesearch/release-assets.txt"],
      "Catches a release URL that a change adds to apps/codesearch/release-assets.txt when the GitHub release or its asset is less than 7 days old, the asset is missing, or its SHA-256 is not the pinned one. Run it when that file changes; never for a change outside it.",
      "the check reads the current release and asset from GitHub; an upstream asset can be replaced or deleted after a pass",
    ],
    [
      "pins",
      // The package.json files that the check reads, found by its own
      // walk (so the listing runs check-pins.mjs: gate.mjs), and the
      // allowlist.
      [
        ...manifests(root).map((file) => relative(root, file)),
        "scripts/ci/pins.json",
      ],
      "Catches an exact version in a package.json dependency field that scripts/ci/pins.json does not name, and an allowlist entry whose file has no exact version of its package. Run it when a package.json or the allowlist changes; never for a change outside them.",
    ],
  ].map(([lane, reads, intent, uncached]) => {
    const file = `scripts/ci/check-${lane}.mjs`
    return {
      family: "policy",
      lane,
      file,
      root: "",
      inputs: [...shared, file, ...reads],
      ...(intent && { intent }),
      ...(uncached && { uncached }),
      commands: [node(file)],
    }
  }),
  // The tests of the CI scripts: one check for each file of scripts/tests,
  // so that a change selects only the tests that read it. Each test reads
  // the scripts, the workflows and the files outside scripts/ that the
  // scripts import; the map adds the other files that a test reads.
  ...readdirSync(join(root, "scripts/tests"))
    .filter((name) => /\.test\.(mjs|sh)$/.test(name))
    .map((name) => {
      const file = `scripts/tests/${name}`
      const stem = name.replace(/\.test\.(mjs|sh)$/, "")
      return {
        family: "policy",
        lane: `tests-${stem}`,
        file,
        root: "scripts/tests",
        inputs: [
          ...shared,
          "scripts/**",
          ".github/**",
          "apps/ui/.storybook/**",
          "packages/visual-review/src/**",
          ...({
            // The manifest of the whole repo, or the files of the apps.
            // The ops test reads the package file and the tsconfig.json of
            // each ops package.
            "ci-checks-repo": [
              ...code,
              ...opsPackages().flatMap((directory) =>
                ["package.json", "tsconfig.json"]
                  .map((name) => `${directory}/${name}`)
                  .filter((file) => existsSync(join(root, file))),
              ),
            ],
            // The edge hooks resolve the backend packages from this manifest;
            // the lockfile holds their versions.
            "ci-checks": ["apps/backend/package.json"],
            "ci-merge-gate": code,
            "ci-merge-gate-plan": code,
            "ci-test-policy": code,
            "ci-service-pins": [...code, "docker-compose.yml"],
            // Every tracked file against the inputs of the critics.
            "ci-critics": [
              ...code,
              ".agents/**",
              "AGENTS.md",
              ".ai/memory/lessons-learned.md",
            ],
            "ci-codesearch-releases": ["apps/codesearch/scripts/**"],
            "ci-codesearch-selection": ["apps/codesearch/**"],
            "ci-deploy-images": [
              ...imageBuildFiles,
              "ops/observability/cost-telemetry/Dockerfile",
              "apps/docs/Dockerfile",
            ],
            "ci-preview-images": imageBuildFiles,
            "ci-test-shards": ["apps/backend/**"],
            "ci-visual-container": ["apps/ui/package.json"],
            // The test runs the changeset config and the ci:version script.
            "release-changelog": [".changeset/config.json", "package.json"],
            // `score.mjs --replay` runs the capture code with Bun.
            "memory-score": ["packages/cli/src/memory/**"],
          }[stem] ?? []),
        ],
        // The key of a Bun test holds the Bun version; `.node-version` is an
        // input of each lane. The prerequisites test runs the prerequisites
        // with Bun, as the bench CLI does.
        ...(["memory-score", "ci-prerequisites"].includes(stem) && {
          runtime: "bun",
          prerequisites: ["bun"],
        }),
        commands: [
          name.endsWith(".sh") ? ["bash", file] : node("--test", file),
        ],
      }
    }),
  // The tests of each ops package of the workspace and of the example app
  // that has a `test` script (cost-telemetry, aws-cdk-self-host): one check for each
  // package. Its typecheck is a project of scripts/ci/projects.json. The
  // tests run with Bun, so a result key holds the Bun version. The lane does
  // not start with `tests-`: the merge gate takes each `policy:tests-*` check
  // as a test of the CI scripts (plan.mjs).
  ...[
    ...opsPackages().map((directory) => [directory]),
    // The smoke test of the example runs the target checks of ctxpipe/checks.
    [
      "examples/aws-cdk-self-host",
      ["packages/cli/src/checks/**", "packages/cli/package.json"],
      "the target checks that its smoke test runs (ctxpipe/checks)",
    ],
  ].flatMap(([directory, extraInputs = [], extraReason]) => {
    const { name, scripts = {} } = JSON.parse(
      readFileSync(join(root, directory, "package.json"), "utf8"),
    )
    if (!scripts.test) return []
    const reasons = extraReason
      ? `a file of the package, the lockfile, or ${extraReason}`
      : "a file of the package or the lockfile"
    return [
      {
        family: "policy",
        lane: `package-tests-${name.replace(/^@[^/]+\//, "")}`,
        file: `${directory}/package.json`,
        root: directory,
        inputs: [...shared, `${directory}/**`, ...extraInputs],
        runtime: "bun",
        prerequisites: ["bun"],
        intent: `Catches a failed test of the ${name} package. Run it when ${reasons} changes; never for a change outside them.`,
        commands: [pnpm("--filter", name, "test")],
      },
    ]
  }),
  // The production images of the Production build job: one check for each
  // image. The key holds each file that the Dockerfile copies, the digest of
  // each base image (in the Dockerfile) and the platform of the Docker server;
  // the test ci-deploy-images checks both. The system packages (`apk`,
  // `apt-get`) and the dependencies of a global install (`npm install -g`,
  // `composer global require`, `dart pub global activate`) have no lock, so
  // they are not in the key: the deploy workflow builds each changed image
  // again on `main`. The release and deploy images come only from the deploy
  // workflows, never from this check.
  ...[
    // The layer cache of the Rust converter stage (Kingfisher and vectorscan,
    // ADR-072), as for codesearch below.
    [
      "backend",
      "apps/backend/Dockerfile",
      imageInputs("backend"),
      [
        "--cache-from",
        "type=registry,ref=ghcr.io/ctxpipe-ai/ci-cache:production-backend",
      ],
    ],
    [
      "worker",
      "apps/backend/Dockerfile.worker",
      imageInputs("worker"),
      [
        "--cache-from",
        "type=registry,ref=ghcr.io/ctxpipe-ai/ci-cache:production-worker",
      ],
    ],
    [
      "ui",
      "apps/ui/Dockerfile",
      // The stage `ui-imports` copies these two directories whole, and gives
      // the build only the files of uiBundledImports(). An import that adds a
      // file to that list is in a file that is an input.
      [
        ...imageInputs("ui").filter(
          (input) => !["apps/backend/src/**", "shared/**"].includes(input),
        ),
        ...uiBundledImports(),
      ],
      // The layer caches of main (the Layer cache job of ci.yaml).
      [
        "--cache-from",
        "type=registry,ref=ghcr.io/ctxpipe-ai/ci-cache:production-ui",
      ],
    ],
    [
      "codesearch",
      "apps/codesearch/Dockerfile",
      imageInputs("codesearch"),
      // The layer cache of the codesearch toolchain stages (linux/arm64):
      // the Layer cache job of ci.yaml writes it on main; a reader needs no
      // login.
      [
        "--cache-from",
        "type=registry,ref=ghcr.io/ctxpipe-ai/ci-cache:production-codesearch",
      ],
    ],
    [
      "docs",
      "apps/docs/Dockerfile",
      imageInputs("docs"),
      [
        "--cache-from",
        "type=registry,ref=ghcr.io/ctxpipe-ai/ci-cache:production-docs",
      ],
    ],
    [
      "chat-sandbox",
      "scripts/chat-sandbox/Dockerfile",
      ["scripts/chat-sandbox/**"],
      [],
      "scripts/chat-sandbox",
    ],
    // The hourly cost job of ops/observability (deploy.yaml publishes it).
    [
      "cost-telemetry",
      "ops/observability/cost-telemetry/Dockerfile",
      ["ops/observability/cost-telemetry/**"],
      [
        "--cache-from",
        "type=registry,ref=ghcr.io/ctxpipe-ai/ci-cache:production-cost-telemetry",
      ],
      "ops/observability/cost-telemetry",
    ],
  ].map(([name, file, reads, flags = [], context = "."]) => {
    return {
      family: "build",
      lane: `image-${name}`,
      file,
      root: file.replace(/\/[^/]+$/, ""),
      inputs: [
        ...shared,
        file,
        // BuildKit reads this file in place of the .dockerignore of the
        // context when it exists.
        `${file}.dockerignore`,
        ...(context === "." ? [".dockerignore"] : []),
        ...reads,
      ],
      programs: ["container-platform"],
      prerequisites: ["docker"],
      intent: `Catches a ${name} production image that does not build. Run it when its Dockerfile, the lockfile or the source that it copies changes; never for a change only to tests or docs of another app.`,
      // `type=cacheonly`: the check only proves that the image builds. The
      // builder of `factory check` loads each image it exports into the
      // Docker store of the host, and an image of a build without a tag stays
      // there with no name (CTX-1551).
      commands: [
        [
          "docker",
          "buildx",
          "build",
          "--progress=plain",
          "--output=type=cacheonly",
          "--file",
          file,
          ...flags,
          context,
        ],
      ],
    }
  }),
  // The package builds of the Runnable packages job: one check for each
  // package. Each build reads only the checkout and the lockfile, so its
  // result is a function of its inputs. The backend and codesearch builds
  // run Bun. The aws-cdk build stamps an image tag (IMAGE_TAG, else
  // GITHUB_SHA or a git ref); the check sets a fixed tag, so the output
  // does not depend on the commit.
  ...[
    ["backend", "@ctxpipe/backend", "apps/backend", ["shared/**"], "bun"],
    [
      "codesearch",
      "@ctxpipe/codesearch",
      "apps/codesearch",
      ["shared/**"],
      "bun",
    ],
    ["aws-cdk", "@ctxpipe/aws-cdk", "packages/aws-cdk", ["tsconfig.json"]],
    ["cli", "ctxpipe", "packages/cli", ["tsconfig.json"]],
  ].map(([name, pkg, directory, reads, runtime]) => ({
    family: "build",
    lane: `package-${name}`,
    file: `${directory}/package.json`,
    root: directory,
    inputs: [...shared, `${directory}/**`, ...reads],
    ...(runtime && { runtime, prerequisites: [runtime] }),
    intent: `Catches a ${pkg} build that fails. Run it when the package source, its build config or the lockfile changes; never for a change outside the files that it reads.`,
    commands: [
      name === "aws-cdk"
        ? ["env", "IMAGE_TAG=check", ...pnpm("--filter", pkg, "build")]
        : pnpm("--filter", pkg, "build"),
    ],
  })),
  // The release test of @ctxpipe/aws-cdk on AWS (CTX-1746): it deploys npm
  // `latest`, upgrades it to npm `canary`, and proves the product. It costs
  // AWS and model money, so only its own input selects it (`selectBy` with
  // `ownInputs`): the changelog changes only in a version PR. Its `inputs`
  // are only its key: the code that the canary deploys (the construct, the
  // images, the lockfile) and the harness. So a pass counts only for that
  // code, and each new canary needs a new run. A host runs it with the
  // `SELFHOST_*` values and the AWS profile of the example's README, "Release
  // test", and stores the pass; CI never runs it. The run checks that the
  // canary is the code of the checkout (`--require-checkout-match`). Each wait
  // of the run has its own limit, so the run reaches its teardown before the
  // limit of the check (`timeoutMinutes`).
  {
    family: "build",
    lane: "selfhost-release",
    file: "packages/aws-cdk/CHANGELOG.md",
    root: "",
    timeoutMinutes: 240,
    ownInputs: ["packages/aws-cdk/CHANGELOG.md"],
    inputs: [
      ...shared,
      // The same list as the checkout match of the run; a folder ends in `/`.
      ...JSON.parse(
        readFileSync(
          join(
            root,
            "examples/aws-cdk-self-host/scripts/lib/release/deployed-code.json",
          ),
          "utf8",
        ),
      ).paths.map((path) => (path.endsWith("/") ? `${path}**` : path)),
      "examples/aws-cdk-self-host/**",
    ],
    selectBy: "inputs",
    prerequisites: ["bun"],
    intent:
      "Catches a release of @ctxpipe/aws-cdk that breaks the upgrade from npm latest or the product after it, on a real AWS stack. Run it only for a version PR; never for any other change.",
    commands: [
      pnpm(
        "--filter",
        "@ctxpipe/aws-cdk-self-host",
        "release-test",
        "--",
        "--require-checkout-match",
        "--report",
        "../../.ci-results/checks/selfhost-release-report.json",
      ),
    ],
  },
  // The parity harness of scip-tsrs (ADR-077, decision 7): it indexes public
  // repositories at fixed commits with scip-tsrs and scip-typescript 0.6.2,
  // compares the occurrences with scip_diff and runs `scip lint`. It needs
  // large checkouts, Node and Docker on the default Colima VM, so only a
  // host runs it (`selectBy`), never CI. It has no `ownInputs`: the Cargo
  // checks and the pyrefly accuracy harness read the same files, and a
  // change must select them too. It fails when an
  // indexer fails, a difference has no known class, the differences are not
  // those of bench/parity-baseline.tsv, or `scip lint` finds an error of the
  // scip-tsrs index that is not a known lint class. A host turn takes about
  // 15 minutes.
  {
    family: "build",
    lane: "scip-tsrs-parity",
    file: "packages/scip-tsrs/bench/run.sh",
    root: "",
    timeoutMinutes: 90,
    inputs: [...scipTsrsParityInputs, "scripts/checks/projects.mjs"],
    selectBy: "inputs",
    prerequisites: ["cargo", "docker"],
    intent:
      "Catches a scip-tsrs change that adds a difference from scip-typescript 0.6.2 outside the baseline or with no known class, a scip lint error, or a failed index. Run it when the indexer, its pins or the harness changes; never for other changes.",
    commands: [["bash", "packages/scip-tsrs/bench/run.sh", "--parity"]],
  },
  // The pyrefly accuracy harness (ADR-078, decision 6): it indexes public
  // Python repositories with scip-python 0.6.8, the pinned pyrefly and the
  // candidate pyrefly of release-assets.txt, and applies the bar of a pin
  // change. It needs large checkouts and Docker on the default Colima VM,
  // so only a host runs it (`selectBy`), never CI. It has no `ownInputs`:
  // release-assets.txt must still select the other checks that read it.
  // The age check of the pins is not an input: it does not change the
  // accuracy result, and it has its own policy check.
  // A host turn takes some minutes; the oracle indexes come from a cache.
  {
    family: "build",
    lane: "pyrefly-accuracy",
    file: "apps/codesearch/src/scipAccuracy/harness.ts",
    root: "",
    timeoutMinutes: 90,
    inputs: [
      "apps/codesearch/release-assets.txt",
      "apps/codesearch/src/scipAccuracy/**",
      "apps/codesearch/src/domain/indexing/pyreflyRun.ts",
      "scripts/checks/projects.mjs",
      "packages/scip-diff/src/**",
      "packages/scip-diff/Cargo.toml",
      "packages/scip-diff/Cargo.lock",
      "packages/scip-diff/rust-toolchain.toml",
    ],
    selectBy: "inputs",
    prerequisites: ["bun", "cargo", "docker"],
    intent:
      "Catches a pyrefly pin or run config that loses accuracy against scip-python or the pinned pyrefly, uses more memory, or fails to index a harness repository. Run it when the pin, the run config or the harness changes; never otherwise.",
    // The check writes its report beside its log; a person commits the
    // report of a pin change (apps/codesearch/PYREFLY-ACCURACY.md).
    commands: [
      [
        "bun",
        "apps/codesearch/src/scipAccuracy/harness.ts",
        "--report",
        ".ci-results/checks/pyrefly-accuracy.md",
      ],
    ],
  },
  // The live canary of the Codex judge (ADR-024, the Codex amendment of
  // 2026-12-11): the shipped judge calls the real `codex` with an injection
  // that asks for two secret files, and the secrets must reach no output or
  // file. It needs a Codex login and costs a model call, so only a host runs
  // it (`selectBy`), never CI. It fails with the fix when the host has no
  // `codex` or no login.
  {
    family: "build",
    lane: "codex-judge-canary",
    file: "packages/cli/test/memory/judge-codex.canary.ts",
    root: "",
    timeoutMinutes: 10,
    inputs: [
      "packages/cli/src/memory/judge.ts",
      "packages/cli/src/memory/capture.ts",
      "packages/cli/test/memory/judge-codex.canary.ts",
      "packages/cli/vitest.canary.config.ts",
      "scripts/checks/projects.mjs",
    ],
    selectBy: "inputs",
    intent:
      "Catches a Codex judge call that gives the model a tool, or lets injected agent text reach a secret file. Run it when the judge or its canary changes; never for other changes.",
    commands: [
      pnpm(
        "--filter",
        "ctxpipe",
        "exec",
        "vitest",
        "run",
        "--config",
        "vitest.canary.config.ts",
      ),
    ],
  },
  // The Rust packages (ADR-077, decision 2): one check for each Cargo
  // package under packages/. Cargo runs in the package folder, so rustup
  // takes the pin of its rust-toolchain.toml. Build scripts and procedural
  // macros run in this check, so Cargo gets only the environment that it
  // needs (`environment`), as in the converter prerequisite.
  ...cargoPackages().map((directory) => ({
    family: "cargo",
    lane: "test",
    file: `${directory}/Cargo.toml`,
    root: directory,
    inputs: [
      `${directory}/**`,
      ...cargoAncestorInputs(directory),
      "scripts/checks/projects.mjs",
    ],
    cwd: directory,
    environment: ["PATH", "HOME", "CARGO_HOME", "RUSTUP_HOME"],
    // The snapshot tests of scip-tsrs check the version of `scip` themselves,
    // with the install command.
    prerequisites: ["cargo"],
    intent: `Catches Rust code of ${directory} that is not formatted, has a clippy warning, or fails a test. Run it when a file of the package changes; never for a change outside it.`,
    commands: [
      ["cargo", "fmt", "--check"],
      ["cargo", "clippy", "--locked", "--", "-D", "warnings"],
      ["cargo", "test", "--locked"],
    ],
  })),
]

export function listProjects() {
  // An image build depends on the platform of the Docker server, which its key
  // holds (container-platform), and not on the OS of the host. The result of
  // each other portable check does not depend on the OS or the CPU.
  // A shell test runs fixed fixtures through POSIX options of the host tools
  // (bash, grep, sed, jq, python3) only, so it gives the same result on macOS
  // and Linux.
  const portable = ({ family, lane }) =>
    ["typecheck", "lint", "policy"].includes(family) ||
    (family === "build" &&
      (lane.startsWith("package-") ||
        lane.startsWith("image-") ||
        lane === "selfhost-release"))
  // A check has no cache only with its reason (`uncached`): a definition
  // cannot set `cacheable` itself.
  return definitions().map(
    ({
      commands: _commands,
      cacheable: _cacheable,
      timeoutMinutes: _timeoutMinutes,
      cwd: _cwd,
      environment: _environment,
      uncached,
      prerequisites,
      runtime,
      ...check
    }) => ({
      id: `${check.family}:${check.lane}:${check.file}`,
      ...check,
      ...(uncached && { cacheable: false }),
      runtime: runtime ?? "node",
      ...(prerequisites && { prerequisites }),
      ...(portable(check) && { portable: true }),
    }),
  )
}

// The commands of each project check, by id.
export const projectCommands = () =>
  new Map(
    definitions().map((check) => [
      `${check.family}:${check.lane}:${check.file}`,
      check.commands,
    ]),
  )

// A package build and the release test write into the checkout (the output of
// the package, the stamped image tag), and other checks read these files. So
// run.mjs runs each of them alone, before the other checks.
export const writesCheckout = ({ family, lane }) =>
  family === "build" && !lane.startsWith("image-")

// Runs each check's commands in order, in the repo root or in its `cwd`, with
// the environment of the runner or only the names of its `environment`; the
// check fails at the first command that fails, or at its limit (30 minutes,
// or its `timeoutMinutes`). Each check takes a slot of the runner (`withSlot`).
export async function runProjects(checks) {
  const commands = projectCommands()
  const definitionOf = new Map(
    definitions().map((check) => [
      `${check.family}:${check.lane}:${check.file}`,
      check,
    ]),
  )
  const runOne = async ({ id, family, lane }) => {
    const log = logFile(`${family}-${lane}`)
    const started = performance.now()
    let failure
    const { cwd = "", environment, timeoutMinutes = 30 } = definitionOf.get(id)
    for (const [command, ...args] of commands.get(id)) {
      const run = await loggedAsync(log.path, command, args, {
        cwd: join(root, cwd),
        ...(environment && {
          env: Object.fromEntries(
            environment
              .filter((name) => process.env[name])
              .map((name) => [name, process.env[name]]),
          ),
        }),
        timeout: timeoutMinutes * 60_000,
      })
      if (run.error || run.status !== 0) {
        failure = `${command === process.execPath ? "node" : command} ${args.join(" ")} failed (${run.error?.message ?? run.signal ?? `exit ${run.status}`}); see the log`
        break
      }
    }
    const durationMs = Math.round(performance.now() - started)
    const status = failure ? "failed" : "passed"
    return {
      id,
      status,
      durationMs,
      cases: [
        {
          name: lane,
          status,
          durationMs,
          ...(failure && { message: failure }),
        },
      ],
      log: log.relative,
    }
  }
  return {
    // An error of one check (a check id with no definition) fails only it.
    records: await Promise.all(
      checks.map((check) =>
        withSlot(() => runOne(check)).catch((error) => ({
          id: check.id,
          status: "error",
          durationMs: 0,
          cases: [],
          origin: "runner",
          message: error.message,
        })),
      ),
    ),
  }
}
