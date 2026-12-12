#!/usr/bin/env node
// find-stores: the finder of the datasources-infra skill (stores-lib.mjs).
// It lists the data stores and the infrastructure of each root of the map.
// It writes nothing. The skill runs only in the repository-wide step, so the
// script refuses --path.
//
// node find-stores.mjs --source /ctxpipe/source/<handle> --source-url <url> --source-path <path> \
//   --roots <root-to-file map> [--root /ctxpipe] [--count | --gate]
//
// With --count, it prints only `{"count": <n>}`: the number of pairs of each id
// and each root (the inputs of the cursor), always of the full list. The host
// runs it before each page and takes the count as the length of the cursor
// (CTX-1487).
//
// With --gate, the host runs it before the model of the first page of a push
// run (CTX-2109). It prints `needsModel`: false when no pair of a root with
// evidence of the id waits (`evidenceWaiting`): no store and no root is new.
// Then it writes the count `gate.no_stores` to patch.json, and the host runs
// no model.
//
// Else, like the other finders, it lists only the entries that wait: an
// entry whose pair of an id and a root is done in the tree of the active step
// (`storeCursor`) is not in the list.
// `done` counts the pairs that are done, and `waiting` the pairs of a root
// with evidence of the id that wait (`evidenceWaiting`). The list ends at the size limit of
// `outputBudget`; then `more` is true. The model writes the plan in parts,
// and the script prints the next entries when it runs again. An entry shows at most 8
// evidence entries; `evidenceTotal` gives the full count, and write-stores.mjs
// reads all of them.

import { scriptStep, stepArgs } from "../../bin/knowledge-lib.mjs"
import { outputBudget, writePatch } from "../../bin/stage-lib.mjs"
import {
  cursorLength,
  evidenceWaiting,
  findStores,
  rootPathsOf,
  storeCandidates,
  storeCursor,
  refuseRootStep,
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
  const candidates = storeCandidates(result)
  const cursor = storeCursor({
    step,
    repository,
    index,
    roots: unitRoots,
    candidates,
    rootPaths: rootPathsOf(result),
  })
  const waiting = evidenceWaiting(cursor.waiting, candidates)
  if (process.argv.includes("--gate")) {
    if (!waiting.length) writePatch(step, { stats: { "gate.no_stores": 1 } })
    print({ needsModel: waiting.length > 0 })
  } else listWaiting(result, waiting, cursor.at)
}

/**
 * Print the entries of the pairs that wait, up to the output budget, with
 * the count of the pairs that are done.
 */
function listWaiting(result, waiting, done) {
  const waits = new Set(waiting.map((w) => `${w.id} ${w.root}`))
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
      for (const item of r[key]) {
        if (!waits.has(`${item.id} ${r.root}`)) continue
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
    done,
    waiting: waiting.length,
    more: budget.more(),
    roots: result.roots
      .map((r) => entries.get(r.root))
      .filter((entry) => entry !== undefined),
    skipped,
  })
}
