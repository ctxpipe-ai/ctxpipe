#!/usr/bin/env node
// find-stores: the finder of the datasources-infra skill (stores-lib.mjs).
// It lists the data stores and the infrastructure of each root of the map.
// It writes nothing. The skill runs only in the repository-wide step, so the
// script refuses --path.
//
// node find-stores.mjs --source /ctxpipe/source/<handle> --source-url <url> --source-path <path> \
//   --roots <root-to-file map> [--root /ctxpipe] [--count]
//
// With --count, it prints only `{"count": <n>}`: the number of pairs of each id
// and each root (the inputs of the cursor), always of the full list. The host
// runs it before each page and takes the count as the length of the cursor
// (CTX-1487).
//
// Else, it lists the work of one page: the next `PAGE_IDS` ids from the
// cursor that have a pair that waits (`storeCursor`), and for each one only
// the roots that wait. A page with all the ids reached the step limit before
// its first write (CTX-1312). `page` names the ids, and `done` and `waiting`
// count all the pairs. The list ends at the size limit of `outputBudget`;
// then `more` is true, and the script prints the next entries when it runs
// again. An entry shows at most 8 evidence entries; `evidenceTotal` gives the
// full count, and write-stores.mjs reads all of them.
//
// It also writes the cursor and `more` to patch.json. So a page that ends
// with no run of the writer does not end the skill as done.

import { scriptStep, stepArgs } from "../../bin/knowledge-lib.mjs"
import { outputBudget, writePatch } from "../../bin/stage-lib.mjs"
import {
  cursorLength,
  cursorStart,
  findStores,
  rootPathsOf,
  storeCandidates,
  storeCursor,
  refuseRootStep,
} from "./stores-lib.mjs"

/**
 * The ids of one page. In production, one page with 6 ids took more than
 * the 9 minutes to the step checkpoint (CTX-1312).
 */
const PAGE_IDS = 2

const { source, rootsFile, rootPath } = stepArgs()
refuseRootStep(rootPath)
const print = (value) => process.stdout.write(`${JSON.stringify(value)}\n`)

// The count needs no context index: `existing` is not in it.
if (process.argv.includes("--count"))
  print({
    count: cursorLength(findStores({ index: [], source, rootsFile })),
  })
else {
  // A pair waits when the tree of the step has not done it.
  const { step, repository, index, roots: unitRoots } = scriptStep()
  const result = findStores({ index, source, rootsFile })
  const candidates = storeCandidates(result)
  const cursor = storeCursor({
    step,
    repository,
    index,
    roots: unitRoots,
    candidates,
    rootPaths: rootPathsOf(result),
    from: cursorStart(step),
  })
  writePatch(step, {
    more: cursor.at < cursor.of,
    finalMore: true,
    cursor: { at: cursor.at },
  })
  const waitingIds = new Set(cursor.waiting.map((w) => w.id))
  const first = Math.floor(cursor.at / result.roots.length)
  const page = candidates
    .slice(first)
    .map((c) => c.id)
    .filter((id) => waitingIds.has(id))
    .slice(0, PAGE_IDS)
  const waits = new Set(
    cursor.waiting
      .filter((w) => page.includes(w.id))
      .map((w) => `${w.id} ${w.root}`),
  )
  // A root with no evidence waits when its store file has its line and its
  // claim is missing. It gets the entry of a root that has evidence.
  const entryById = new Map()
  for (const r of result.roots)
    for (const item of [...r.stores, ...r.infrastructure])
      if (!entryById.has(item.id)) entryById.set(item.id, item)
  const budget = outputBudget()
  const entries = new Map()
  const emptyEntry = (root) => ({
    root,
    stores: [],
    infrastructure: [],
    skipped: [],
  })
  const entryOf = (root) => {
    if (!entries.has(root)) entries.set(root, emptyEntry(root))
    return entries.get(root)
  }
  // The stores and kinds that wait come first, so that a long list of
  // skipped files cannot hide them. A root entry counts in the budget too.
  for (const r of result.roots)
    for (const key of ["stores", "infrastructure"])
      for (const id of page) {
        if (!waits.has(`${id} ${r.root}`)) continue
        if (id.startsWith("Database:") !== (key === "stores")) continue
        const item = r[key].find((e) => e.id === id) ?? entryById.get(id)
        const shown = { ...item, evidence: item.evidence.slice(0, 8) }
        if (!entries.has(r.root) && !budget.take(emptyEntry(r.root))) continue
        if (budget.take(shown)) entryOf(r.root)[key].push(shown)
      }
  for (const r of result.roots)
    for (const skip of r.skipped) {
      if (!entries.has(r.root) && !budget.take(emptyEntry(r.root))) continue
      if (budget.take(skip)) entryOf(r.root).skipped.push(skip)
    }
  const skipped = result.skipped.filter((skip) => budget.take(skip))
  print({
    page,
    done: cursor.done,
    waiting: cursor.waiting.length,
    more: budget.more(),
    roots: result.roots
      .map((r) => entries.get(r.root))
      .filter((entry) => entry !== undefined),
    skipped,
  })
}
