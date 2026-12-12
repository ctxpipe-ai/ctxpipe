import { existsSync, readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { z } from "zod"

/** The folder of the runner: arms.json and grade.py. */
export const RUNNER = fileURLToPath(new URL("../runner/", import.meta.url))

/** The setup of a step or of the judge is not complete. */
export class SetupError extends Error {}

/** `text` as a pattern that matches only itself. */
export const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** The fields of the plan of a twin that the steps and the judge read. */
const planSchema = z.object({
  version: z.string(),
  /** T, the date of the snapshot. */
  cutoff: z.string(),
  corpora: z.array(
    z.object({
      repositories: z.array(z.object({ source: z.string(), sha: z.string() })),
    }),
  ),
})

/** The fields of a twin of arms.json that the task set reads. */
const twinSchema = z.object({
  plan: z.string(),
  /** The folders of the context repo: `slack` holds the mail threads. */
  context: z.object({ repo: z.string(), paths: z.array(z.string()) }),
  /**
   * The vendor-JSON store of the twin. A Confluence page of the store can
   * keep the URL of its original page (`ctxpipe.source`).
   */
  store: z.string().optional(),
  taskset: z.object({
    /** The org in the prompts: "the ORG organization". */
    org: z.string(),
    /** The repository with the name of the product. Each task id starts with it. */
    product: z.string(),
    /**
     * True: each task is in the split `dev`. The org of a user has no
     * holdout, because nobody tunes on its tasks (org.py).
     */
    oneSplit: z.boolean().default(false),
    /** What the agents see, in the prompt of the panel. */
    sources: z.string(),
    /** The record kinds of a T5 trail, in its family rule. */
    records: z.string(),
    /**
     * A pattern of a context path or of a host of the twin, and its vendor
     * URL. The judge sees the vendor URL; a corpus document gets it too.
     */
    urls: z.array(z.tuple([z.string(), z.string()])),
    /** A link or a record name that a task text must not hold. */
    leak: z.string(),
    /** The contributor guideline pages: the dump of T10a. */
    rulePages: z.array(z.string()).default([]),
    /** The dev tasks that a review moved to the holdout. */
    holdoutMoves: z.array(z.string()).default([]),
    /**
     * The candidates of a family that the draft of this twin reads, in place
     * of DRAFTS (Flink: T5 is its only family, and it drafts more).
     */
    drafts: z.record(z.string(), z.number().int().nonnegative()).default({}),
    /**
     * The citation forms of grade.py for the sources other than GitHub: a
     * pattern of a cited record and the template of its key. The GitHub
     * forms come from the owner. gold.json holds all of them, because
     * grade.py runs in the task. With no forms, grade.py uses its Zulip forms.
     */
    citations: z.array(z.tuple([z.string(), z.string()])).optional(),
    /** The tool names of the source tools of the twin, which the judge does not see. */
    tools: z.array(z.string()).default([]),
    /**
     * True: the people keep their real public logins and names (the CTO,
     * 2026-12-01, for Flink and GitLab). False: the task and the gold name
     * no person (the Zulip twin, with pseudonyms).
     */
    publicLogins: z.boolean().default(false),
    /**
     * The map of each store ref to its context path (`store-to-context.ts
     * --refs`), and the vendor URL of a mail thread (`$1` is its id, the
     * end of its store ref). The context path of a thread holds no id.
     * Only a twin with mail threads (`slack` in `context.paths`) needs it.
     */
    refs: z.object({ file: z.string(), threadUrl: z.string() }).optional(),
  }),
})

/** A mail thread in the Slack shape: its channel id and its timestamp. */
export const THREAD_PATH =
  /slack\/channels\/[\w-]+--(\w+)\/threads\/\d{4}\/\d{2}\/(\d+\.\d+)\/thread\.md/

/** A path of a twin that can start with `~/`, in the home folder. */
const expandHome = (path: string) => path.replace(/^~(?=\/)/, homedir())

/**
 * Read the twin `name` and its plan: of arms.json (or of `armsFile`), else of
 * the folder of a user org (`twin.json`, which org.py writes).
 */
export async function loadTwin(
  name: string,
  armsFile = join(RUNNER, "arms.json"),
) {
  const { twins } = z
    .object({ twins: z.record(z.string(), z.looseObject({})) })
    .parse(JSON.parse(await readFile(armsFile, "utf8")))
  const own = expandHome(`~/.cache/ctxpipe-bench/orgs/${name}/twin.json`)
  if (!twins[name] && !existsSync(own))
    throw new SetupError(`arms.json has no twin ${name}, and no ${own}.`)
  const parsed = twinSchema.safeParse(
    twins[name] ?? JSON.parse(await readFile(own, "utf8")),
  )
  if (!parsed.success)
    throw new SetupError(
      `The twin ${name} has no valid \`taskset\`: ${parsed.error.message}`,
    )
  const config = parsed.data
  const plan = planSchema.parse(
    JSON.parse(await readFile(resolve(RUNNER, config.plan), "utf8")),
  )
  const shas = Object.fromEntries(
    (plan.corpora[0]?.repositories ?? []).map(({ source, sha }) => [
      source,
      sha,
    ]),
  )
  const owner = Object.keys(shas)[0]?.split("/")[0]
  if (!owner) throw new SetupError(`The plan of ${name} has no repository.`)
  const { refs } = config.taskset
  if (config.context.paths.includes("slack") && !refs)
    throw new SetupError(
      `The twin ${name} has mail threads (slack), but its taskset has no refs: their vendor URLs need the refs map.`,
    )
  // The message ids of each mail thread, by its channel and its timestamp
  // (`C123/1740790771.000000`). The root comes first: store-to-context.ts
  // writes it first. Read on first use: only a thread needs it.
  let threads: Map<string, string[]> | undefined
  const threadsOf = () => {
    if (threads || !refs) return threads
    const file = expandHome(refs.file)
    if (!existsSync(file))
      throw new SetupError(
        `The twin ${name} needs its refs map ${file} (store-to-context.ts --refs).`,
      )
    const map = z
      .record(z.string(), z.string())
      .parse(JSON.parse(readFileSync(file, "utf8")))
    threads = new Map()
    for (const [ref, path] of Object.entries(map)) {
      const thread = THREAD_PATH.exec(path)
      if (!thread) continue
      const key = `${thread[1]}/${thread[2]}`
      const id = ref.slice(ref.lastIndexOf("/") + 1)
      const ids = threads.get(key)
      if (ids) ids.push(id)
      else threads.set(key, [id])
    }
    return threads
  }
  return {
    ...config.taskset,
    name,
    contextRepo: config.context.repo,
    plan,
    shas,
    repos: Object.keys(shas).map((repo) => repo.split("/")[1] ?? repo),
    /** The GitHub owner of the repositories of the plan: one for each twin. */
    owner,
    /** The day of T, as the prompts name it. */
    snapshotDay: plan.cutoff.slice(0, 10),
    /** The vendor URL of the mail thread `CHANNEL/TS`: the URL of its root. */
    threadUrl: (key: string) => {
      const root = threadsOf()?.get(key)?.[0]
      return root && refs ? refs.threadUrl.replace("$1", root) : undefined
    },
    /** The message ids of the mail thread `CHANNEL/TS`, the root first. */
    threadIds: (key: string) => threadsOf()?.get(key) ?? [],
    /**
     * The URL of the original page of the Confluence page `id`
     * (`ctxpipe.source` of the page in the store). Undefined when the twin
     * has no store, or the page has no such URL.
     */
    pageSource: (id: string) => {
      if (!config.store) return undefined
      const file = join(
        expandHome(config.store),
        "confluence/pages",
        `${id}.json`,
      )
      if (!existsSync(file)) return undefined
      return z
        .object({ ctxpipe: z.object({ source: z.string() }).optional() })
        .parse(JSON.parse(readFileSync(file, "utf8"))).ctxpipe?.source
    },
  }
}
export type Twin = Awaited<ReturnType<typeof loadTwin>>
