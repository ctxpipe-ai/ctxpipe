import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  readFileSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs"
import { join } from "node:path"

/*
 * The example app as a self-hoster has it: a folder outside the workspace
 * with the npm tarball of `@ctxpipe/aws-cdk`, not the workspace copy. The
 * release test deploys one version, then puts the next one in the same
 * folder and deploys again, as the README "Upgrading an existing stack" says.
 *
 * No npm install runs: the host holds the AWS and the keychain access, and
 * an install resolves the dependency tree outside the rules of the pnpm
 * workspace (release age, build-script allowlist). The tarball is only
 * unpacked. Its two dependencies, `aws-cdk-lib` and `constructs`, and the
 * `cdk` and `tsx` programs are the copies of the workspace lockfile.
 */

const exampleRoot = join(__dirname, "..", "..", "..")
const workspaceModules = join(exampleRoot, "node_modules")

/** Runs a command with its output on this terminal; throws on a failure. */
const run = (command: string, args: string[], cwd: string) => {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" })
  if (result.status !== 0)
    throw new Error(
      `${command} ${args.join(" ")} failed (exit ${result.status})`,
    )
}

/** Makes the app folder with `bin/app.ts`, `cdk.json` and the npm version. */
export function makeApp(dir: string, version: string): void {
  mkdirSync(join(dir, "bin"), { recursive: true })
  copyFileSync(join(exampleRoot, "bin", "app.ts"), join(dir, "bin", "app.ts"))
  copyFileSync(join(exampleRoot, "cdk.json"), join(dir, "cdk.json"))
  mkdirSync(join(dir, "node_modules"), { recursive: true })
  for (const name of ["aws-cdk-lib", "constructs"])
    symlinkSync(
      realpathSync(join(workspaceModules, name)),
      join(dir, "node_modules", name),
    )
  upgradeApp(dir, version)
}

/** Puts the npm tarball of another version of `@ctxpipe/aws-cdk` in the app folder. */
export function upgradeApp(dir: string, version: string): void {
  const target = join(dir, "node_modules", "@ctxpipe", "aws-cdk")
  rmSync(target, { recursive: true, force: true })
  mkdirSync(target, { recursive: true })
  // `npm pack` of a registry version checks the integrity of the tarball
  // and runs no script.
  const packed = spawnSync(
    "npm",
    ["pack", `@ctxpipe/aws-cdk@${version}`, "--ignore-scripts", "--json"],
    { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  )
  const file = (JSON.parse(packed.stdout || "[]") as { filename?: string }[])[0]
    ?.filename
  if (packed.status !== 0 || !file)
    throw new Error(`npm pack @ctxpipe/aws-cdk@${version} failed.`)
  run("tar", ["-xzf", file, "-C", target, "--strip-components=1"], dir)
  rmSync(join(dir, file))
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
    join(workspaceModules, ".bin", "cdk"),
    [
      "deploy",
      "--app",
      `${join(workspaceModules, ".bin", "tsx")} bin/app.ts`,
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
 * The files of the code that the candidate deploys that differ between the
 * commit `sha` (the stamp of the installed candidate) and HEAD of the
 * checkout: the construct source, and the source of its images (the apps,
 * `shared/`, the chat sandbox, the patches, and the files outside them that
 * the image builds read: the lockfile, the workspace manifests, the
 * manifest of `packages/visual-review` that the installs read,
 * `tsconfig.json`, `.dockerignore`, and the script that the UI build runs). A test, a story or a screenshot
 * does not ship, and the docs site is not part of the stack, so they do not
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
      "apps",
      "shared",
      "scripts/chat-sandbox",
      "patches",
      "pnpm-lock.yaml",
      "package.json",
      "pnpm-workspace.yaml",
      "tsconfig.json",
      ".dockerignore",
      "scripts/checks/ui-bundled-imports.mjs",
      "packages/visual-review/package.json",
      ":(exclude)apps/docs",
      ...["**/*.test.*", "**/*.stories.*", "**/screenshots/**"].map(
        (glob) => `:(exclude,glob)${glob}`,
      ),
    ],
    { cwd: repoRoot, encoding: "utf8" },
  )
  if (result.status !== 0)
    throw new Error(
      `git diff ${sha} HEAD failed: ${result.stderr.trim()}. Fetch main, so that the checkout has the candidate's commit.`,
    )
  return result.stdout.split("\n").filter(Boolean)
}
