import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import type { SandboxHandle } from "@tanstack/ai-sandbox"
import { dockerSandbox } from "@tanstack/ai-sandbox-docker"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { workspaceChatDockerImage } from "../workspaces/chat-runtime.js"
import { ingestOpenCodeConfig } from "./ingest-opencode.js"
import { collectIngestStep } from "./ingest-prepare.js"
import {
  dockerRootExec,
  ROOT_STDERR_MAX_BYTES,
  ROOT_STDOUT_EVENT_MAX_BYTES,
  ROOT_STDOUT_MAX_BYTES,
  runAsRoot,
} from "./ingest-root.js"
import {
  discoverIngestRoots,
  ingestAgentEnv,
  ingestShardPreparedBundle,
  prepareIngestShard,
  refreshIngestShardBundle,
  runIngestShardStep,
} from "./ingest-shard-ops.js"
import { withIngestStepOutput } from "./ingest-step-output.js"
import { gitSource, validatePatchStep } from "./patch-validator.js"
import { readIngestSkillBundle } from "./skill-bundle.js"

/*
 * Contract (Docker): the shard commands of the ingest runtime in a real chat
 * sandbox image. Prepare clones the source and the context repository and
 * seals them; discover-roots runs the bundle script as the agent; a script
 * skill stages a file that the host validator accepts; a later step fetches
 * the shard ref first. The remotes are local repositories in the container;
 * the closed egress of a real shard is the T03 contract.
 */

const SOURCE_URL = "https://github.com/example-org/checkout-api"
// The source file of SOURCE_URL in the Workspace: the value of `sources`.
const SOURCE_PATH = "sources/github/example-org/checkout-api.md"
const WORKSPACE_ID = "ws_contract"
const GIT_ENV = {
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.com",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.com",
  GIT_AUTHOR_DATE: "2026-09-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-09-01T00:00:00Z",
}
const SOURCE_FILES: Record<string, string> = {
  "package.json": '{ "name": "checkout-api" }\n',
  "services/orders/package.json": '{ "name": "orders" }\n',
  "services/orders/src/index.ts": "export const orders = []\n",
}
const CONTEXT_FILES: Record<string, string> = { "README.md": "# Context\n" }
/**
 * A first source commit older than the 180-day window: the source clone is
 * shallow, and it has no blob of this commit.
 */
const OLD_SOURCE_FILES: Record<string, string> = {
  "package.json": '{ "name": "checkout-api", "private": true }\n',
}
const OLD_DATE = {
  GIT_AUTHOR_DATE: "2025-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2025-01-01T00:00:00Z",
}
/** A script skill of the plan: it stages one library file for its root. */
const LIBRARIES_SCRIPT = `#!/usr/bin/env node
import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
const out = execFileSync("ctxpipe-stage", ["knowledge/libraries/orders.md"]).toString()
const path = out.trim().split(" ").pop()
writeFileSync(path, "---\\nkind: Library\\nname: orders\\n---\\n# orders\\n\\nThe library of " + process.env.CTXPIPE_ROOT + " in " + process.env.CTXPIPE_SOURCE + ".\\n")
`

let host: string
let bundleDir: string

function quote(value: string) {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/** The same commits on the host and in the container: fixed dates and author. */
function hostRepo(
  files: Record<string, string>,
  old?: Record<string, string>,
): { dir: string; sha: string } {
  const dir = mkdtempSync(join(host, "repo-"))
  const write = (tree: Record<string, string>) => {
    for (const [path, content] of Object.entries(tree)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), content)
    }
  }
  const git = (args: string[], dates = {}) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, ...GIT_ENV, ...dates },
    }).trim()
  git(["init", "-q", "-b", "main"])
  if (old) {
    write(old)
    git(["add", "-A"])
    git(["commit", "-q", "-m", "old"], OLD_DATE)
  }
  write(files)
  git(["add", "-A"])
  git(["commit", "-q", "-m", "seed"])
  return { dir, sha: git(["rev-parse", "HEAD"]) }
}

async function containerRepo(
  handle: SandboxHandle,
  remote: string,
  files: Record<string, string>,
  old?: Record<string, string>,
): Promise<string> {
  const work = `${remote}.work`
  const commit = async (
    tree: Record<string, string>,
    message: string,
    dates = {},
  ) => {
    for (const [path, content] of Object.entries(tree)) {
      await handle.process.exec(`mkdir -p ${quote(dirname(`${work}/${path}`))}`)
      await handle.fs.write(`${work}/${path}`, content)
    }
    const result = await handle.process.exec(
      `cd ${work} && git add -A && git commit -q -m ${message}`,
      { env: { ...GIT_ENV, ...dates } },
    )
    if (result.exitCode !== 0) throw new Error(result.stderr)
  }
  await handle.process.exec(
    `mkdir -p ${work} && git -C ${work} init -q -b main`,
  )
  if (old) await commit(old, "old", OLD_DATE)
  await commit(files, "seed")
  // The remote allows a filter, as GitHub does, so a blobless clone of it
  // is partial.
  const result = await handle.process.exec(
    `git clone -q --bare ${work} ${remote} && git -C ${remote} config uploadpack.allowFilter true && git -C ${work} rev-parse HEAD`,
  )
  if (result.exitCode !== 0) throw new Error(result.stderr)
  return result.stdout.trim()
}

beforeAll(async () => {
  host = mkdtempSync(join(tmpdir(), "ingest-shard-ops-"))
  const real = await readIngestSkillBundle()
  bundleDir = join(host, "bundle")
  for (const file of real.files) {
    mkdirSync(dirname(join(bundleDir, file.path)), { recursive: true })
    writeFileSync(join(bundleDir, file.path), file.content, {
      mode: file.executable ? 0o755 : 0o644,
    })
  }
  mkdirSync(join(bundleDir, "versions"))
  writeFileSync(join(bundleDir, `versions/${real.version}.md`), "Fixture.\n")
  mkdirSync(join(bundleDir, "libraries/scripts"), { recursive: true })
  writeFileSync(
    join(bundleDir, "libraries/SKILL.md"),
    "---\nname: libraries\ndescription: Fixture script skill.\n---\n# libraries\n",
  )
  writeFileSync(
    join(bundleDir, "libraries/scripts/libraries.mjs"),
    LIBRARIES_SCRIPT,
  )
})

afterAll(() => {
  rmSync(host, { recursive: true, force: true })
})

describe("ingest shard commands in a Docker sandbox", () => {
  it(
    "prepares the checkouts, discovers the roots, and runs a script step on the fetched shard ref",
    { timeout: 300_000 },
    async () => {
      const bundle = await readIngestSkillBundle(bundleDir)
      const provider = dockerSandbox({ image: workspaceChatDockerImage() })
      const handle = await provider.create({
        id: `ingest-ops-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      })
      try {
        const root = dockerRootExec(handle.id)
        // Root fetches from the default user's local remotes in this test.
        await runAsRoot(root, "git config --system --add safe.directory '*'")
        const sourceSha = await containerRepo(
          handle,
          "/tmp/remotes/source.git",
          SOURCE_FILES,
          OLD_SOURCE_FILES,
        )
        const contextSha = await containerRepo(
          handle,
          "/tmp/remotes/context.git",
          CONTEXT_FILES,
        )
        const hostSource = hostRepo(SOURCE_FILES, OLD_SOURCE_FILES)
        const hostContext = hostRepo(CONTEXT_FILES)
        expect([sourceSha, contextSha]).toEqual([
          hostSource.sha,
          hostContext.sha,
        ])

        const agentEnv = await ingestAgentEnv(root, {
          modelProxyUrl: "http://127.0.0.1:9/v1",
        })
        expect(await ingestShardPreparedBundle(root)).toBeNull()
        await prepareIngestShard(handle, root, {
          bundle,
          opencodeConfig: ingestOpenCodeConfig({
            modelBase: "stub",
            models: [],
            skills: bundle.skills,
            proxyAddsCredentials: true,
            toolBridgeUrl: "http://127.0.0.1:9/tool-bridge",
          }),
          agentEnv,
          // A file URL: git ignores the filter and the history window for
          // a plain path, so only this clone is shallow and blobless.
          source: {
            url: "file:///tmp/remotes/source.git",
            sha: sourceSha,
            blobless: true,
          },
          contexts: [
            { workspaceId: WORKSPACE_ID, url: "/tmp/remotes/context.git" },
          ],
          now: new Date("2026-10-01T00:00:00Z"),
        })
        expect(await ingestShardPreparedBundle(root)).toBe(bundle.name)
        const heads = await root(
          `git -C /ctxpipe/source/source rev-parse HEAD --is-shallow-repository && stat -c %U /ctxpipe/source/source /ctxpipe/context/${WORKSPACE_ID}`,
        )
        expect(heads.stdout.trim().split("\n")).toEqual([
          sourceSha,
          "true",
          "root",
          "root",
        ])

        // A deploy with another bundle (CTX-1503): root puts the new skills
        // in place and keeps the sealed checkouts.
        const next = {
          ...bundle,
          name: "ingest-1111111111111111",
          files: [
            ...bundle.files,
            {
              path: "bin/deploy-note.txt",
              content: Buffer.from("Bundle B\n"),
              executable: false,
            },
          ],
        }
        // A file that an earlier agent left in its home.
        await runAsRoot(root, "touch /ctxpipe/home/left-by-agent")
        await refreshIngestShardBundle(handle, root, {
          bundle: next,
          opencodeConfig: ingestOpenCodeConfig({
            modelBase: "stub",
            models: [],
            skills: next.skills,
            proxyAddsCredentials: true,
            toolBridgeUrl: "http://127.0.0.1:9/tool-bridge",
          }),
        })
        expect(await ingestShardPreparedBundle(root)).toBe(next.name)
        const refreshed = await root(
          `cat /ctxpipe/skills/bin/deploy-note.txt && stat -c %U /ctxpipe/skills/bin/deploy-note.txt && git -C /ctxpipe/source/source rev-parse HEAD && ls -A /ctxpipe/home | wc -l`,
        )
        expect(refreshed.stdout.trim().split("\n")).toEqual([
          "Bundle B",
          "root",
          sourceSha,
          "0",
        ])

        // No workspace manifest names `services/orders`, so the script keeps
        // the repository root and gives the folder to the model to choose.
        const script = {
          roots: [{ path: ".", manifests: ["package.json"], evidence: ["."] }],
          ambiguous: [
            {
              manifest: null,
              reason: "No workspace manifest names these folders",
              candidates: [
                { path: "services/orders", manifests: ["package.json"] },
              ],
            },
          ],
          skipped: [],
        }
        // The model step (CTX-1514): an `opencode run` on the given model
        // reads the ambiguous entries that root wrote, and writes its choice.
        await handle.process.exec("mkdir -p /tmp/fake-roots-bin")
        await handle.fs.write(
          "/tmp/fake-roots-bin/opencode",
          [
            "#!/bin/sh",
            'echo "$@" > /ctxpipe/home/args',
            `node -e 'const a = require("/ctxpipe/ambiguous.json").ambiguous; require("fs").writeFileSync("/ctxpipe/out/roots.json", JSON.stringify({ roots: a.flatMap((e) => e.candidates.map((c) => ({ path: c.path }))) }))'`,
            `echo '{"type":"step_finish","part":{"tokens":{"input":40,"output":4}}}'`,
          ].join("\n"),
        )
        await handle.process.exec("chmod 755 /tmp/fake-roots-bin/opencode")
        const fakeEnv = {
          ...agentEnv,
          PATH: `/tmp/fake-roots-bin:${agentEnv.PATH}`,
        }
        expect(
          await discoverIngestRoots(root, fakeEnv, { model: "ctxpipe/fast" }),
        ).toEqual({
          script,
          model: { roots: [{ path: "services/orders" }] },
          usage: { inputTokens: 40, outputTokens: 4 },
        })
        expect((await root("cat /ctxpipe/home/args")).stdout).toContain(
          "--model ctxpipe/fast",
        )
        // A model step that fails gives no choice and says why.
        await handle.fs.write(
          "/tmp/fake-roots-bin/opencode",
          "#!/bin/sh\nexit 3\n",
        )
        expect(
          await discoverIngestRoots(root, fakeEnv, { model: "ctxpipe/fast" }),
        ).toEqual({
          script,
          model: null,
          usage: { inputTokens: 0, outputTokens: 0, unknownSteps: 1 },
          problems: [
            "The model step failed (3), so no ambiguous root is planned",
          ],
        })
        // At the checkpoint the model stops, and the step keeps the script
        // roots with no model choice.
        await handle.fs.write(
          "/tmp/fake-roots-bin/opencode",
          `#!/bin/sh\necho '{"type":"step_finish","part":{"tokens":{"input":7,"output":1}}}'\nexec sleep 300\n`,
        )
        expect(
          await discoverIngestRoots(root, fakeEnv, {
            model: "ctxpipe/fast",
            checkpoint: AbortSignal.timeout(3000),
          }),
        ).toEqual({
          script,
          model: null,
          usage: { inputTokens: 7, outputTokens: 1 },
          problems: [
            "The model step reached its time limit, so no ambiguous root is planned",
          ],
        })

        const step = {
          name: `skill:repository:libraries:${WORKSPACE_ID}`,
          skill: "libraries",
          run: "script" as const,
          root: null,
          workspaceId: WORKSPACE_ID,
          baseCommit: contextSha,
          rootMap: { roots: [] },
          signal: AbortSignal.timeout(120_000),
        }
        await runIngestShardStep(root, {
          step,
          agentEnv,
          remote: "/tmp/remotes/context.git",
          sourceUrl: SOURCE_URL,
          sourcePath: SOURCE_PATH,
          index: '{"entries":[]}',
        })
        const tar = await collectIngestStep(handle, root)
        const result = await withIngestStepOutput(tar, (stagedDir) =>
          validatePatchStep({
            repoDir: hostContext.dir,
            baseCommit: contextSha,
            stagedDir,
            source: { url: SOURCE_URL, sha: sourceSha },
            sourcePath: SOURCE_PATH,
            skill: "libraries",
            bundle: bundle.name,
            ...gitSource(hostSource.dir, hostSource.sha),
          }),
        )
        expect(result.rejections).toEqual([])
        expect(result.accepted).toEqual([
          { op: "create", path: "knowledge/libraries/orders.md" },
        ])

        // The next step starts at the shard ref tip, which only the remote has.
        const ref = `refs/ctxpipe/ingest/run_contract/${WORKSPACE_ID}/shards/0`
        const pushed = await handle.process.exec(
          `cd /tmp/remotes/context.git.work && git commit -q --allow-empty -m step && git push -q /tmp/remotes/context.git HEAD:${ref} && git rev-parse HEAD`,
          { env: GIT_ENV },
        )
        expect(pushed.exitCode, pushed.stderr).toBe(0)
        const tip = pushed.stdout.trim()
        await runIngestShardStep(root, {
          step: { ...step, baseCommit: tip, fetchRef: ref },
          agentEnv,
          remote: "/tmp/remotes/context.git",
          sourceUrl: SOURCE_URL,
          sourcePath: SOURCE_PATH,
        })
        const at = await root(
          `git -C /ctxpipe/context/${WORKSPACE_ID} rev-parse HEAD && cat /ctxpipe/step.json`,
        )
        expect(at.stdout).toContain(tip)
        expect(at.stdout).toContain(`"baseCommit":"${tip}"`)

        // A large root map with non-ASCII roots: a part boundary falls
        // inside multi-byte characters, also inside a surrogate pair.
        const rootMap = {
          roots: Array.from({ length: 400 }, (_, i) => ({
            path: `services/größe-日本-😀-${i}`,
            manifests: [`services/größe-日本-😀-${i}/package.json`],
            evidence: ["😀".repeat(40)],
            files: [`knowledge/libraries/ü-${i}.md`],
          })),
        }
        await runIngestShardStep(root, {
          step: { ...step, baseCommit: tip, fetchRef: ref, rootMap },
          agentEnv,
          remote: "/tmp/remotes/context.git",
          sourceUrl: SOURCE_URL,
          sourcePath: SOURCE_PATH,
        })
        const written = await handle.fs.readBytes("/ctxpipe/roots.json")
        expect(Buffer.from(written).toString("utf8")).toBe(
          JSON.stringify(rootMap),
        )

        // A step that writes more than the tar cap into /ctxpipe/out: the
        // sandbox refuses the tar, so the host never reads it (CTX-971).
        await runAsRoot(
          root,
          "head -c 5242880 /dev/urandom > /ctxpipe/out/files/large.bin",
        )
        await expect(collectIngestStep(handle, root)).rejects.toThrow(
          /The step output is \d+ bytes; the limit is 4194304 bytes/,
        )

        // A command that writes 32 MiB of short lines through the Docker
        // stream: the worker keeps only the start of stdout (CTX-971).
        const noisy = await root("yes | head -c 33554432")
        expect(noisy.exitCode).toBe(0)
        expect(noisy.stdoutTruncated).toBe(true)
        expect(Buffer.byteLength(noisy.stdout)).toBe(ROOT_STDOUT_MAX_BYTES)

        // `opencode run` that writes far more than the caps: 1 MiB tool
        // lines, with a `step_finish` line after each. The worker keeps
        // every usage line, the last error line, and the end of stderr.
        const finish = (i: number) =>
          JSON.stringify({
            type: "step_finish",
            part: { tokens: { input: i, output: 1 } },
          })
        const tool = "head -c 1048575 /dev/zero | tr '\\0' x; echo"
        const run = await root(
          `i=0; while [ $i -lt 32 ]; do ${tool}; printf '{"type":"step_finish","part":{"tokens":{"input":%d,"output":1}}}\\n' $i; { printf '%d:' $i; ${tool}; } >&2; i=$((i+1)); done; printf '{"type":"error","error":{"name":"APIError"}}'; printf 'the last error' >&2`,
        )
        expect(run.exitCode).toBe(0)
        expect(run.stdoutTruncated).toBe(true)
        expect(Buffer.byteLength(run.stdout)).toBeLessThanOrEqual(
          ROOT_STDOUT_MAX_BYTES + ROOT_STDOUT_EVENT_MAX_BYTES,
        )
        const lines = run.stdout.split("\n")
        expect(
          lines.filter((line) => line.startsWith('{"type":"step_finish"')),
        ).toEqual(Array.from({ length: 32 }, (_, i) => finish(i)))
        expect(lines.at(-1)).toBe(
          '{"type":"error","error":{"name":"APIError"}}',
        )
        expect(Buffer.byteLength(run.stderr)).toBe(ROOT_STDERR_MAX_BYTES)
        expect(run.stderr.endsWith("the last error")).toBe(true)
      } finally {
        await provider.destroy({ id: handle.id })
      }
    },
  )

  it(
    "at the checkpoint, a model step stops the model and keeps its staged files as a page with more; with no staged file, it fails at the time limit (CTX-1312)",
    { timeout: 300_000 },
    async () => {
      const bundle = await readIngestSkillBundle(bundleDir)
      const provider = dockerSandbox({ image: workspaceChatDockerImage() })
      const handle = await provider.create({
        id: `ingest-ops-checkpoint-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      })
      try {
        const root = dockerRootExec(handle.id)
        await runAsRoot(root, "git config --system --add safe.directory '*'")
        const sourceSha = await containerRepo(
          handle,
          "/tmp/remotes/source.git",
          SOURCE_FILES,
        )
        const contextSha = await containerRepo(
          handle,
          "/tmp/remotes/context.git",
          CONTEXT_FILES,
        )
        const hostSource = hostRepo(SOURCE_FILES)
        const hostContext = hostRepo(CONTEXT_FILES)
        const agentEnv = await ingestAgentEnv(root, {
          modelProxyUrl: "http://127.0.0.1:9/v1",
        })
        await prepareIngestShard(handle, root, {
          bundle,
          opencodeConfig: ingestOpenCodeConfig({
            modelBase: "stub",
            models: [],
            skills: bundle.skills,
            proxyAddsCredentials: true,
            toolBridgeUrl: "http://127.0.0.1:9/tool-bridge",
          }),
          agentEnv,
          source: {
            url: "file:///tmp/remotes/source.git",
            sha: sourceSha,
            blobless: true,
          },
          contexts: [
            { workspaceId: WORKSPACE_ID, url: "/tmp/remotes/context.git" },
          ],
          now: new Date("2026-10-01T00:00:00Z"),
        })
        // An `opencode run` that finishes one model call, stages a file when
        // `stage` is set, and then works on past the checkpoint.
        const fakeOpenCode = (stage: boolean) =>
          [
            "#!/bin/sh",
            ...(stage
              ? [
                  "path=$(ctxpipe-stage knowledge/databases/orders.md | awk '{print $NF}')",
                  `printf -- '---\\nkind: Database\\nname: PostgreSQL for orders\\nsummary: Primary store for order data.\\n---\\n\\n# PostgreSQL for orders\\n\\nRole: primary store.\\n' > "$path"`,
                ]
              : []),
            `echo '{"type":"step_finish","part":{"tokens":{"input":100,"output":10}}}'`,
            "touch /ctxpipe/home/ready",
            "exec sleep 86405",
          ].join("\n")
        await handle.process.exec("mkdir -p /tmp/fake-bin")
        const modelStep = async (stage: boolean) => {
          await handle.fs.write("/tmp/fake-bin/opencode", fakeOpenCode(stage))
          await handle.process.exec("chmod 755 /tmp/fake-bin/opencode")
          const checkpoint = new AbortController()
          const running = runIngestShardStep(root, {
            step: {
              name: `skill:repository:datasources-infra:${WORKSPACE_ID}`,
              skill: "datasources-infra",
              run: "model",
              root: null,
              workspaceId: WORKSPACE_ID,
              baseCommit: contextSha,
              rootMap: { roots: [] },
              signal: AbortSignal.timeout(240_000),
              checkpoint: checkpoint.signal,
            },
            agentEnv: { ...agentEnv, PATH: `/tmp/fake-bin:${agentEnv.PATH}` },
            remote: "/tmp/remotes/context.git",
            sourceUrl: SOURCE_URL,
            sourcePath: SOURCE_PATH,
            index: '{"entries":[]}',
          })
          const outcome = running.then(
            (result) => ({ result }),
            (error: Error) => ({ error: error.message }),
          )
          while (
            (await root("test -f /ctxpipe/home/ready")).exitCode !== 0 &&
            !(await Promise.race([outcome, Promise.resolve(undefined)]))
          ) {}
          checkpoint.abort(new Error("The ingest step reached its time limit"))
          return outcome
        }

        expect(await modelStep(true)).toEqual({
          result: { usage: { inputTokens: 100, outputTokens: 10 } },
        })
        expect(
          (await root("pgrep -f 'sleep 8640[5]' || true")).stdout.trim(),
        ).toBe("")
        const patch = JSON.parse(
          (await root("cat /ctxpipe/out/patch.json")).stdout,
        )
        expect(patch).toMatchObject({ more: true })
        const tar = await collectIngestStep(handle, root)
        const result = await withIngestStepOutput(tar, (stagedDir) =>
          validatePatchStep({
            repoDir: hostContext.dir,
            baseCommit: contextSha,
            stagedDir,
            source: { url: SOURCE_URL, sha: sourceSha },
            sourcePath: SOURCE_PATH,
            skill: "datasources-infra",
            bundle: bundle.name,
            ...gitSource(hostSource.dir, hostSource.sha),
          }),
        )
        expect(result.rejections).toEqual([])
        expect(result.accepted).toEqual([
          { op: "create", path: "knowledge/databases/orders.md" },
        ])

        // A model that staged nothing by the checkpoint leaves nothing to
        // keep: the attempt fails at the time limit, as before.
        expect(await modelStep(false)).toEqual({
          error: "The ingest step reached its time limit",
        })

        // What root reads after the checkpoint: a regular file of a limited
        // size, when no agent process is left.
        const finishWith = async (...lines: string[]) => {
          await handle.fs.write(
            "/tmp/fake-bin/ctxpipe-finish",
            ["#!/bin/sh", "cd /ctxpipe/out", ...lines].join("\n"),
          )
          await handle.process.exec("chmod 755 /tmp/fake-bin/ctxpipe-finish")
          return modelStep(true)
        }
        const ops = `{"ops":[{"note":"in the file"}]}`
        const refused = {
          error: expect.stringMatching(/^(?!.*in the file).*regular file/s),
        }
        expect(
          await finishWith(
            `echo '${ops}' > patch.json`,
            "setsid sleep 86406 >/dev/null 2>&1 &",
          ),
        ).toHaveProperty("result")
        expect(
          (await root("pgrep -f 'sleep 8640[6]' || true")).stdout.trim(),
        ).toBe("")
        expect(
          await finishWith(
            `echo '${ops}' > other.json`,
            "ln -sf other.json patch.json",
          ),
        ).toEqual(refused)
        expect(
          await finishWith(
            `{ echo '${ops}'; head -c 1048576 /dev/zero | tr '\\0' ' '; } > patch.json`,
          ),
        ).toEqual(refused)
        expect(await finishWith("echo 'in the file' > patch.json")).toEqual(
          refused,
        )
      } finally {
        await provider.destroy({ id: handle.id })
      }
    },
  )

  it(
    "stops the plain git clone of prepare at the step's signal when the git host sends nothing, and sets the low speed limit on the clone",
    { timeout: 300_000 },
    async () => {
      const bundle = await readIngestSkillBundle(bundleDir)
      const provider = dockerSandbox({ image: workspaceChatDockerImage() })
      const handle = await provider.create({
        id: `ingest-ops-stall-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      })
      try {
        const root = dockerRootExec(handle.id)
        // A git host that accepts the connection and never answers.
        const silent = await handle.process.spawn(
          `node -e "require('net').createServer(() => {}).listen(9418, '127.0.0.1', () => console.log('ready'))"`,
        )
        for await (const chunk of silent.stdout)
          if (chunk.includes("ready")) break
        const commands: string[] = []
        const recorded: Pick<SandboxHandle, "fs" | "process"> = {
          fs: handle.fs,
          process: {
            exec: (command, options) => {
              commands.push(command)
              return handle.process.exec(command, options)
            },
            spawn: (command, options) => handle.process.spawn(command, options),
          },
        }
        const agentEnv = await ingestAgentEnv(root, {
          modelProxyUrl: "http://127.0.0.1:9/v1",
        })
        const controller = new AbortController()
        const started = Date.now()
        const outcome = prepareIngestShard(recorded, root, {
          bundle,
          opencodeConfig: ingestOpenCodeConfig({
            modelBase: "stub",
            models: [],
            skills: bundle.skills,
            proxyAddsCredentials: true,
            toolBridgeUrl: "http://127.0.0.1:9/tool-bridge",
          }),
          agentEnv,
          source: {
            url: "http://127.0.0.1:9418/team/app.git",
            sha: "a".repeat(40),
            blobless: false,
          },
          contexts: [],
          now: new Date("2026-10-01T00:00:00Z"),
          signal: controller.signal,
        }).then(
          () => "prepared",
          (error: unknown) => String(error),
        )
        // Abort while the clone waits; git's low speed limit (60 s) and the
        // step limit (10 min) are both later.
        await new Promise((resolve) => setTimeout(resolve, 15_000))
        const clone = commands.find((command) =>
          command.includes("127.0.0.1:9418"),
        )
        controller.abort(new Error("The ingest step reached its time limit"))
        expect(await outcome).not.toBe("prepared")
        expect(Date.now() - started).toBeLessThan(45_000)
        expect(await ingestShardPreparedBundle(root)).toBeNull()
        expect(clone).toContain(
          "git clone -q -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 --no-checkout",
        )
        await silent.kill()
      } finally {
        await provider.destroy({ id: handle.id })
      }
    },
  )
})
