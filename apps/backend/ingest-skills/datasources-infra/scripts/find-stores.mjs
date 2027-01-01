#!/usr/bin/env node
// find-stores: the finder of the datasources-infra skill (stores-lib.mjs).
// It lists the data stores and the infrastructure of each root of the map.
// It stages no file. The skill runs only in the repository-wide step, so the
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
// Else, it lists the work of one page: the next 2 ids from the cursor that
// have a pair that waits (`storeCursor`), and for each one the roots that
// wait. In production, a page with 6 ids took more than the 9 minutes to the
// step checkpoint (CTX-1312). A page also ends at the size limit of
// `outputBudget`; the next page then starts inside the id. `page` names the
// ids. An entry shows at most 8 evidence entries; `evidenceTotal` gives the
// full count, and write-stores.mjs reads all of them.
//
// It also writes the cursor and `more` to patch.json, so that a page that
// ends with no run of the writer does not end the skill as done. It writes
// what it listed to page.json, so that the writer takes a decision only on a
// pair that the model saw.

import { scriptStep, stepArgs } from "../../bin/knowledge-lib.mjs"
import { outputBudget, writePatch } from "../../bin/stage-lib.mjs"
import {
  cursorLength,
  findStores,
  refuseRootStep,
  rootPathsOf,
  storeCandidates,
  storeCursor,
  writeStorePage,
} from "./stores-lib.mjs"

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
  const rootPaths = rootPathsOf(result)
  const { at, of, waiting } = storeCursor({
    step,
    repository,
    index,
    roots: unitRoots,
    candidates: storeCandidates(result),
    rootPaths,
  })
  writePatch(step, { cursor: { at, of } })

  const budget = outputBudget()
  const entries = new Map()
  const entryOf = (root) => {
    const empty = { root, stores: [], infrastructure: [], skipped: [] }
    if (!entries.has(root) && budget.take(empty)) entries.set(root, empty)
    return entries.get(root)
  }
  const foundIn = new Map(result.roots.map((r) => [r.root, r]))
  /** Each id of the page, with the position after its last listed pair. */
  const page = new Map()
  // The stores and kinds that wait come first, so that a long list of
  // skipped files cannot hide them. A root entry counts in the budget too.
  for (const { candidate, root, position } of waiting) {
    if (!page.has(candidate.id) && page.size === 2) break
    const key = candidate.kind === "Database" ? "stores" : "infrastructure"
    const item =
      foundIn.get(root)[key].find((e) => e.id === candidate.id) ??
      candidate.entry
    const shown = { ...item, evidence: item.evidence.slice(0, 8) }
    const entry = entryOf(root)
    if (!entry || !budget.take(shown)) break
    entry[key].push(shown)
    page.set(candidate.id, position + 1)
  }
  writeStorePage(step, page)
  for (const r of result.roots)
    for (const skip of r.skipped) {
      const entry = entryOf(r.root)
      if (entry && budget.take(skip)) entry.skipped.push(skip)
    }
  const skipped = result.skipped.filter((skip) => budget.take(skip))
  print({
    page: [...page.keys()],
    roots: rootPaths
      .map((root) => entries.get(root))
      .filter((entry) => entry !== undefined),
    skipped,
  })
}
