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
  alias:
    "The YAML has more aliases than the limit, or an alias to a value around it",
}

/**
 * Each document of `text`, in order: `{ value }`, or `{ error }` with a text
 * of `YAML_ERRORS`. A document with an error does not change the others. A
 * text of more than `maxBytes` is one error, and an empty text gives no
 * document. `maxAliases` limits the aliases of a document, and also how far
 * they multiply; the default refuses each alias.
 */
export function readYamlDocuments(text, { maxBytes, maxAliases = 0 }) {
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
      : problemOf(document.contents, maxAliases)
    if (problem) return { error: YAML_ERRORS[problem] }
    try {
      const value = document.toJS({ maxAliasCount: maxAliases })
      return height(value) > MAX_DEPTH
        ? { error: YAML_ERRORS.depth }
        : { value }
    } catch {
      return { error: YAML_ERRORS.alias }
    }
  })
}

/** The name of the first thing in the tree that the reader refuses, or null. */
function problemOf(root, maxAliases) {
  let aliases = 0
  // A list and not a recursion, so that a deep tree cannot use all the stack.
  const open = [{ node: root, depth: 0, anchors: [] }]
  while (open.length) {
    const { node, depth, anchors } = open.pop()
    if (!node) continue
    if (isAlias(node)) {
      // An alias to a node around it gives a value that holds itself.
      if (++aliases > maxAliases || anchors.includes(node.source))
        return "alias"
      continue
    }
    if (node.tag) return "tag"
    if (isScalar(node)) continue
    if (depth >= MAX_DEPTH) return "depth"
    const below = {
      depth: depth + 1,
      anchors: node.anchor ? [...anchors, node.anchor] : anchors,
    }
    if (isSeq(node)) {
      for (const item of node.items) open.push({ node: item, ...below })
    } else if (isMap(node)) {
      const keys = new Set()
      for (const { key, value } of node.items) {
        if (!isScalar(key) || (key.value === "<<" && key.type === "PLAIN"))
          return "key"
        if (key.tag) return "tag"
        const name = String(key.value)
        if (keys.has(name)) return "duplicate"
        keys.add(name)
        open.push({ node: value, ...below })
      }
    }
  }
  return null
}

/**
 * The levels of a value, with each alias in place: an alias to a deep value
 * makes the tree deeper than its text. It is `Infinity` below MAX_DEPTH, so
 * the recursion has a limit. `known` keeps the levels of a value that more
 * than one alias shares, so the time is linear.
 */
function height(value, depth = 0, known = new Map()) {
  if (value === null || typeof value !== "object") return 0
  if (known.has(value)) return known.get(value)
  if (depth >= MAX_DEPTH) return Number.POSITIVE_INFINITY
  let below = 0
  for (const item of Object.values(value))
    below = Math.max(below, height(item, depth + 1, known))
  known.set(value, below + 1)
  return below + 1
}
