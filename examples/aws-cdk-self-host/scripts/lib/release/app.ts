import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/*
 * The example app as a self-hoster has it: a folder outside the workspace
 * that installs `@ctxpipe/aws-cdk` from npm, not the workspace copy. The
 * release test deploys one version, then installs the next one in the same
 * folder and deploys again, as the README "Upgrading an existing stack" says.
 */

const exampleRoot = join(__dirname, "..", "..", "..")

/** Runs a command with its output on this terminal; throws on a failure. */
const run = (command: string, args: string[], cwd: string) => {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" })
  if (result.status !== 0)
    throw new Error(
      `${command} ${args.join(" ")} failed (exit ${result.status})`,
    )
}

// npm runs no install script of a package: the host holds the AWS and the
// keychain access, and these installs are outside the rules of the pnpm
// workspace (release age, build-script allowlist).
const install = ["install", "--no-audit", "--no-fund", "--ignore-scripts"]

/** The version of `name` that the lockfile of the workspace installed. */
const lockedVersion = (name: string): string =>
  (
    JSON.parse(
      readFileSync(
        join(exampleRoot, "node_modules", name, "package.json"),
        "utf8",
      ),
    ) as { version: string }
  ).version

/**
 * Makes the app folder with `bin/app.ts`, `cdk.json` and the npm version. The
 * other dependencies are the exact versions of the workspace lockfile.
 */
export function makeApp(dir: string, version: string): void {
  mkdirSync(join(dir, "bin"), { recursive: true })
  copyFileSync(join(exampleRoot, "bin", "app.ts"), join(dir, "bin", "app.ts"))
  copyFileSync(join(exampleRoot, "cdk.json"), join(dir, "cdk.json"))
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: "ctxpipe-self-host-release-test",
        private: true,
        dependencies: {
          "@ctxpipe/aws-cdk": version,
          "aws-cdk-lib": lockedVersion("aws-cdk-lib"),
          constructs: lockedVersion("constructs"),
        },
        devDependencies: {
          "aws-cdk": lockedVersion("aws-cdk"),
          tsx: lockedVersion("tsx"),
        },
      },
      null,
      2,
    )}\n`,
  )
  run("npm", install, dir)
}

/** Installs another version of `@ctxpipe/aws-cdk` in the app folder. */
export function upgradeApp(dir: string, version: string): void {
  run("npm", [...install, `@ctxpipe/aws-cdk@${version}`], dir)
}

/** The version of `@ctxpipe/aws-cdk` that the app folder has installed. */
export function installedVersion(dir: string): string {
  return (
    JSON.parse(
      readFileSync(
        join(dir, "node_modules", "@ctxpipe", "aws-cdk", "package.json"),
        "utf8",
      ),
    ) as { version: string }
  ).version
}

/**
 * The commit whose images the installed version runs: the build of the
 * package stamps it (`packages/aws-cdk/scripts/stamp-image-tag.mjs`). It
 * throws when the stamp is not a full commit sha (a tag such as `latest`
 * binds to no commit).
 */
export function installedImageTag(dir: string): string {
  const stamp = readFileSync(
    join(
      dir,
      "node_modules",
      "@ctxpipe",
      "aws-cdk",
      "lib",
      "pinned-service-image-tag.js",
    ),
    "utf8",
  )
  const tag = /PINNED_SERVICE_IMAGE_TAG = "([0-9a-f]{40})"/.exec(stamp)?.[1]
  if (!tag)
    throw new Error(
      "The installed @ctxpipe/aws-cdk has no image tag stamp of a commit.",
    )
  return tag
}

/** `cdk deploy` of the app folder, with the context and the tags of the run. */
export function deploy(
  dir: string,
  context: Record<string, string>,
  tags: Record<string, string>,
): void {
  run(
    "npx",
    [
      "cdk",
      "deploy",
      "--require-approval",
      "never",
      "--progress",
      "events",
      ...Object.entries(context).flatMap(([key, value]) => [
        "-c",
        `${key}=${value}`,
      ]),
      ...Object.entries(tags).flatMap(([key, value]) => [
        "--tags",
        `${key}=${value}`,
      ]),
    ],
    dir,
  )
}

/**
 * The files of `packages/aws-cdk/src` that differ between the commit `sha`
 * (the stamp of the installed candidate) and HEAD of the checkout. Test
 * files do not ship (the package publishes only `lib/`), so they do not
 * count. An empty list means that the candidate is the code of the checkout.
 */
export function sourceChanges(repoRoot: string, sha: string): string[] {
  const result = spawnSync(
    "git",
    [
      "diff",
      "--name-only",
      sha,
      "HEAD",
      "--",
      "packages/aws-cdk/src",
      ":(exclude,glob)packages/aws-cdk/src/**/*.test.ts",
    ],
    { cwd: repoRoot, encoding: "utf8" },
  )
  if (result.status !== 0)
    throw new Error(
      `git diff ${sha} HEAD failed: ${result.stderr.trim()}. Fetch main, so that the checkout has the candidate's commit.`,
    )
  return result.stdout.split("\n").filter(Boolean)
}
