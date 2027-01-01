// The one YAML reader of the skill scripts for source files with nested
// lists, flow collections, or more than one document. It uses the `yaml` package, which
// the host adds to the bundle (`node_modules/yaml`, skill-bundle.ts).
//
// The files are hostile. The reader gives plain data only (strings, numbers,
// booleans, null, lists, and maps), it refuses what a description file does
// not need, and it gives a fixed text in place of a throw. No text of the
// file is in an error, so a script can write the error to `skipped`.

import { isAlias, isMap, isScalar, isSeq, parseAllDocuments } from "yaml"

const MAX_DEPTH = 64

export const YAML_ERRORS = {
  size: "The YAML text is larger than the size limit",
  invalid: "The YAML is not valid",
  depth: `The YAML is more than ${MAX_DEPTH} levels deep`,
  duplicate: "The YAML has a map with a duplicate key",
  key: "The YAML has a merge key, or a key that is not a scalar",
  tag: "The YAML has a tag",
  alias: "The YAML has an alias",
}

/**
 * Each document of `text`, in order: `{ value }`, or `{ error }` with a text
 * of `YAML_ERRORS`. A document with an error does not change the others. A
 * text of more than `maxBytes` is one error, and an empty text gives no
 * document. It refuses each alias: a few aliases can multiply to a very large
 * value.
 */
export function readYamlDocuments(text, { maxBytes }) {
  if (Buffer.byteLength(text) > maxBytes) return [{ error: YAML_ERRORS.size }]
  let documents
  try {
    documents = parseAllDocuments(text, {
      // `problemOf` finds a duplicate key: the check of the package takes
      // quadratic time.
      uniqueKeys: false,
      prettyErrors: false,
      logLevel: "silent",
      // A `%YAML 1.1` line must not bring dates, sets, or merge keys.
      schema: "core",
    })
  } catch {
    return [{ error: YAML_ERRORS.invalid }]
  }
  return [...documents].map((document) => {
    const problem = document.errors.length
      ? "invalid"
      : problemOf(document.contents)
    return problem
      ? { error: YAML_ERRORS[problem] }
      : { value: document.toJS() }
  })
}

/** The name of the first thing in the tree that the reader refuses, or null. */
function problemOf(root) {
  // A list and not a recursion, so that a deep tree cannot use all the stack.
  const open = [{ node: root, depth: 0 }]
  while (open.length) {
    const { node, depth } = open.pop()
    if (!node) continue
    if (isAlias(node)) return "alias"
    if (node.tag) return "tag"
    if (isScalar(node)) continue
    if (depth >= MAX_DEPTH) return "depth"
    if (isSeq(node)) {
      for (const item of node.items) open.push({ node: item, depth: depth + 1 })
    } else if (isMap(node)) {
      const keys = new Set()
      for (const { key, value } of node.items) {
        if (!isScalar(key) || (key.value === "<<" && key.type === "PLAIN"))
          return "key"
        if (key.tag) return "tag"
        const name = String(key.value)
        if (keys.has(name)) return "duplicate"
        keys.add(name)
        open.push({ node: value, depth: depth + 1 })
      }
    }
  }
  return null
}
