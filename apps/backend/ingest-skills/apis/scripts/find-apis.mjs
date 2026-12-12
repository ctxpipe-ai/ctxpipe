#!/usr/bin/env node
// find-apis: list the HTTP operations that one code root of a source
// repository defines, as JSON that matches ../find.schema.json. It reads only
// tracked files at HEAD. The result is evidence for the model; the model
// groups the operations into APIs and the writer script writes the files.
//
// node find-apis.mjs --root /ctxpipe --source /ctxpipe/source/<handle> \
//   --source-url <url> --source-path <path> --roots <root-to-file map> \
//   --path <root path> [--count | --gate]
//
// The root-to-file map lists each root of the run; the script leaves out the
// files of nested roots.
//
// With --count, it is the finder of the cursor (CTX-1487): it prints
// `{"count": <n>}`, the candidate operations of the root (the operations of
// the specifications and the routes, one for each method and path), and
// writes nothing. write-apis.mjs counts the same candidates that are done.
//
// With --gate, the host runs it before the model of a push run (CTX-1801), as
// the scan gate of the dependencies skill. It prints `needsModel`: false when
// the scripts found operations, each one is done, and the Service file of the
// root links each API file of the root (the end of the cursor of
// write-apis.mjs). Then it writes the count `gate.no_operations` to
// patch.json, and the host runs no model. The model starts for a root where
// the scripts find no operation, and for a root with an operation that only
// the model found: only the model finds the routes of a framework that joins
// paths at run time (SKILL.md step 5).
//
// Else it lists only the operations that wait: an operation that is done at
// the step base or in the staged tree (`doneOperations`) is not in the list.
// The list has no count limit. It ends at the size limit of `outputBudget`,
// so that the model can read it; then `more` is true, and the model runs the
// script again after the writer has written the listed operations.

import { readFileSync } from "node:fs"

import {
  fileClaims,
  relativeTo,
  scriptStep,
  stepArgs,
} from "../../bin/knowledge-lib.mjs"
import {
  currentStep,
  fail,
  outputBudget,
  stepTexts,
  writePatch,
} from "../../bin/stage-lib.mjs"
import {
  candidateOperations,
  discoverApis,
  doneOperations,
  operationKey,
} from "./apis-lib.mjs"

const { root, source, rootsFile, rootPath, repository } = stepArgs()
const codeRoot = rootPath ?? fail("Give --path <root path>")
const listed = JSON.parse(readFileSync(rootsFile, "utf8")).roots
if (!Array.isArray(listed)) fail(`${rootsFile} has no roots list`)
const others = listed.map((r) => r?.path).filter((p) => typeof p === "string")
const found = discoverApis(source, codeRoot, others)
const candidates = candidateOperations(found)
if (process.argv.includes("--count")) {
  process.stdout.write(`${JSON.stringify({ count: candidates.size })}\n`)
} else if (process.argv.includes("--gate")) {
  const { step, roots } = scriptStep()
  const { done, apiFiles, modelOperations } = doneOperations(step, {
    repository,
    codeRoot,
    candidates,
  })
  const services = (roots.find((r) => r.path === codeRoot)?.files ?? [])
    .filter((f) => f.kind === "Service")
    .map((f) => f.path)
  const claims =
    services.length === 1
      ? (fileClaims(stepTexts(step, services).get(services[0]) ?? "") ??
        new Set())
      : null
  const linked =
    !claims ||
    apiFiles.every((file) =>
      claims.has(`${relativeTo(services[0], file.path)} EXPOSES_API`),
    )
  const needsModel =
    candidates.size === 0 ||
    done.size < candidates.size ||
    modelOperations > 0 ||
    !linked
  if (!needsModel) writePatch(step, { stats: { "gate.no_operations": 1 } })
  process.stdout.write(`${JSON.stringify({ needsModel })}\n`)
} else {
  const { done } = doneOperations(currentStep(root), {
    repository,
    codeRoot,
    candidates,
  })
  const budget = outputBudget()
  /** True for an operation that waits and fits in the output. */
  const take = (item) =>
    !done.has(operationKey(item.method, item.path)) && budget.take(item)
  const specs = found.specs.map((spec) => ({
    ...spec,
    operations: spec.operations.filter(take),
  }))
  const routes = found.routes.filter(take)
  process.stdout.write(
    `${JSON.stringify({
      root: found.root,
      done: done.size,
      waiting: candidates.size - done.size,
      more: budget.more(),
      specs,
      routes,
      skipped: found.skipped,
    })}\n`,
  )
}
