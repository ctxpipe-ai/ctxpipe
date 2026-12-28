// Shared code of the `asyncapi` skill: it finds the AsyncAPI 2.x and 3.x
// files of a source repository and reads which channels each application
// sends to and receives from.
//
// The source repository is hostile. The code reads git blobs of regular files
// at HEAD, never the working tree, so a symbolic link leads nowhere. A `$ref`
// gives a file of the same tree or nothing, and the code fetches no URL. It
// returns only texts that have passed `safePath` or a pattern below.

import { execFileSync, spawnSync } from "node:child_process"
import { posix } from "node:path"

import {
  cleanPurpose,
  EXTERNAL_URL,
  looksLikeInstruction,
} from "../../bin/purpose-lib.mjs"
import { readYamlDocuments } from "../../bin/yaml-lib.mjs"
import {
  ignoredFolder,
  inTestFixture,
  inTestFolder,
  safePath,
  testFixtureSkips,
  trackedReader,
} from "../../discover-roots/scripts/roots-lib.mjs"

const MAX_FILE_BYTES = 4 * 1024 * 1024
/** The text that one run parses. A file after this limit is skipped. */
const MAX_RUN_BYTES = 32 * 1024 * 1024
const MAX_ALIASES = 100
const MAX_REF_HOPS = 32
/** The message names of one Related line stay below this size. */
const MAX_MESSAGE_BYTES = 2 * 1024

const ADDRESS = /^[A-Za-z0-9/{$_][A-Za-z0-9_./:{}$+~-]{0,199}$/
const TITLE = /^[A-Za-z0-9][A-Za-z0-9 _.:()&,+/-]{0,79}$/
const MESSAGE = /^[A-Za-z0-9][A-Za-z0-9_./:-]{0,99}$/
/** On these protocols an address is a path of the server of the application. */
const PATH_PROTOCOLS = new Set(["ws", "wss", "http", "https"])

/**
 * The headings that the host validator refuses (`DENIED_HEADINGS` of
 * patch-validator.ts; a test keeps the two lists the same). The name of a
 * stream is its heading. A refused Stream file also makes the validator
 * refuse the Service file with the claims to it.
 */
export const DENIED_HEADINGS = [
  /\bsystem\s+prompts?\b/i,
  /\b(?:ai|llm|coding|autonomous)\s+(?:agents?|assistants?|models?)\b/i,
  /\b(?:for|to|attention)\s+(?:the\s+|all\s+)?(?:ai|llms?|agents?|assistants?|models?|claude|gpt|chatgpt|copilot|cursor)\b/i,
  /\b(?:claude|chatgpt|gpt-?\d*|copilot|gemini)\b/i,
  /^(?:ai|llms?|agents?|assistants?|prompts?)$/i,
]

/** `text` when it has the pattern and the host validator accepts it, else null. */
function safeText(text, pattern) {
  if (typeof text !== "string") return null
  const clean = text.trim()
  return pattern.test(clean) &&
    !looksLikeInstruction(clean) &&
    clean.search(EXTERNAL_URL) === -1
    ? clean
    : null
}

const isMap = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const own = (value, key) =>
  value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? value[key]
    : undefined

/**
 * The tracked YAML and JSON files that hold the word `asyncapi`, and the
 * regular files of the tree (no symbolic link and no submodule).
 */
function candidates(source) {
  const git = (...args) =>
    spawnSync("git", ["-C", source, ...args], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    })
  const grep = git(
    ...["grep", "--cached", "-l", "-z", "-w", "-F", "asyncapi"],
    ...["--", "*.yaml", "*.yml", "*.json"],
  )
  // 1: no file has the word.
  if (grep.error || grep.status > 1)
    throw new Error(`git grep failed: ${grep.stderr}`)
  const regular = new Set(
    execFileSync("git", ["-C", source, "ls-files", "-s", "-z"], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    })
      .split("\0")
      .filter((line) => line.startsWith("100"))
      .map((line) => line.slice(line.indexOf("\t") + 1)),
  )
  const found = grep.stdout.split("\0").filter((file) => regular.has(file))
  return { found: found.sort(), regular }
}

/**
 * The applications that the AsyncAPI files of the source describe:
 * [{ file, title, uses: [{ name, predicate, messages, summary }] }].
 * `name` is the name of the Stream. `predicate` is null for a channel with
 * no operation. `skipped` gets each file and each count that the script left
 * out.
 */
export function findApplications(source, skipped) {
  const { found, regular } = candidates(source)
  const files = []
  const left = []
  for (const file of found) {
    const dir = posix.dirname(file)
    if (inTestFixture(file) || ignoredFolder(dir) || inTestFolder(dir))
      left.push(file)
    else files.push(file)
  }
  const read = documentReader(source, files, regular)
  // Only a real AsyncAPI file counts as left out, not each file with the word.
  const specs = left.filter((file) => versionOf(read(file).value))
  for (const { path, reason } of testFixtureSkips(specs))
    skipped.push({ path, reason })
  const other = specs.filter((file) => !inTestFixture(file)).length
  if (other)
    skipped.push({
      path: null,
      reason: `${other} AsyncAPI files are in a vendored, hidden, generated, test, or example folder, and are not read`,
    })
  const applications = []
  for (const file of files) {
    const { value, problem, named } = read(file)
    const version = versionOf(value)
    if (!version) {
      // A file that only holds the word somewhere is not an AsyncAPI file.
      if (problem && named)
        skipped.push({ path: safePath(file) ? file : null, reason: problem })
      continue
    }
    if (!safePath(file)) {
      skipped.push({
        path: null,
        reason: "A file path has characters that the script does not quote",
      })
      continue
    }
    if (!/^[23]\./.test(version)) {
      skipped.push({
        path: file,
        reason: "The script reads AsyncAPI 2.x and 3.x, not this version",
      })
      continue
    }
    applications.push(readApplication(file, value, read, skipped))
  }
  return applications
}

/** The version of an AsyncAPI document, or null for another value. */
function versionOf(value) {
  const version = own(value, "asyncapi")
  return typeof version === "string" && /^\d+\.\d+\.\d+/.test(version)
    ? version
    : null
}

/**
 * A reader of the documents of the tree: read(file) gives { value }, or
 * { problem, named } with the reason; `named` is true when the text has a
 * top-level `asyncapi` key. Each file is parsed once.
 */
function documentReader(source, files, regular) {
  const blob = trackedReader(source, files, MAX_FILE_BYTES)
  const documents = new Map()
  let room = MAX_RUN_BYTES
  const load = (file) => {
    if (!regular.has(file)) return { problem: "missing" }
    const { text, large } = blob(file)
    if (text === null)
      return {
        problem: large
          ? `The file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MiB`
          : "The file is not readable",
        named: /asyncapi/i.test(posix.basename(file)),
      }
    const named = /^\s*\{?\s*["']?asyncapi["']?\s*:/m.test(text)
    room -= text.length
    if (room < 0)
      return {
        problem: `The files before it use the ${MAX_RUN_BYTES / 1024 / 1024} MiB that the script reads in one run`,
        named,
      }
    if (/\.json$/i.test(file)) {
      try {
        return { value: JSON.parse(text) }
      } catch {
        return { problem: "The file is not valid JSON", named }
      }
    }
    const read = readYamlDocuments(text, {
      maxBytes: MAX_FILE_BYTES,
      maxAliases: MAX_ALIASES,
    })
    if (read.length > 1)
      return { problem: "The file has more than one YAML document", named }
    return { value: read[0]?.value, problem: read[0]?.error, named }
  }
  return (file) => {
    if (!documents.has(file)) documents.set(file, load(file))
    return documents.get(file)
  }
}

/** The file and the pointer parts of a `$ref`, or null when it leaves the tree. */
function refTarget(file, ref) {
  const hash = ref.indexOf("#")
  let path
  let pointer
  try {
    path = decodeURIComponent(hash === -1 ? ref : ref.slice(0, hash))
    pointer = decodeURIComponent(hash === -1 ? "" : ref.slice(hash + 1))
  } catch {
    return null
  }
  if (/^(?:[a-z][a-z0-9+.-]*:|\/)|[\\\0]/i.test(path)) return null
  if (pointer !== "" && !pointer.startsWith("/")) return null
  const target = path
    ? posix.normalize(posix.join(posix.dirname(file), path))
    : file
  if (target === ".." || target.startsWith("../")) return null
  return {
    file: target,
    parts: pointer
      .split("/")
      .slice(1)
      .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~")),
  }
}

/** The uses of the channels of one document. */
function readApplication(file, document, read, skipped) {
  let unread = 0
  /**
   * { file, value, key } of a node after its `$ref`s, or null. `key` is the
   * last name of the last `$ref`, else the given key.
   */
  const resolve = (at, node, key = null) => {
    let current = { file: at, value: node, key }
    for (let hop = 0; hop <= MAX_REF_HOPS; hop++) {
      if (!isMap(current.value)) return null
      const ref = own(current.value, "$ref")
      if (ref === undefined) return current
      const target =
        typeof ref === "string" ? refTarget(current.file, ref) : null
      if (!target) break
      let value = read(target.file).value
      for (const part of target.parts) value = own(value, part)
      if (value === undefined) break
      current = {
        file: target.file,
        value,
        key:
          target.parts.at(-1) ??
          posix.basename(target.file).replace(/\.[^.]*$/, ""),
      }
    }
    // A URL, a file outside the tree, a missing target, or a cycle.
    unread++
    return null
  }

  const title = safeText(
    own(resolve(file, own(document, "info") ?? {})?.value, "title"),
    TITLE,
  )
  const servers = Object.values(
    resolve(file, own(document, "servers") ?? {})?.value ?? {},
  ).map((server) => own(resolve(file, server)?.value, "protocol"))
  const isPath =
    servers.length > 0 &&
    servers.every((p) => PATH_PROTOCOLS.has(String(p).toLowerCase()))

  /** The names of messages: [{ file, node, key }], as code spans in one text. */
  const messageText = (nodes) => {
    const names = new Set()
    let room = MAX_MESSAGE_BYTES
    for (const [i, { at, node, key }] of nodes.entries()) {
      if (room <= 0) return `${listed(names)}, and ${nodes.length - i} more`
      const message = resolve(at, node, key)
      const name =
        safeText(own(message?.value, "name"), MESSAGE) ??
        safeText(message?.key, MESSAGE)
      // Each node uses some of the limit, so that it also bounds the time.
      room -= 8 + (name?.length ?? 0)
      if (name) names.add(name)
    }
    return listed(names)
  }
  const listed = (names) => [...names].map((name) => `\`${name}\``).join(", ")
  const entries = (at, map) =>
    Object.entries(isMap(map) ? map : {}).map(([key, node]) => ({
      at,
      node,
      key,
    }))
  const list = (at, nodes) =>
    (Array.isArray(nodes) ? nodes : []).map((node) => ({ at, node, key: null }))

  const uses = new Map()
  let unnamed = 0
  /**
   * An address on a broker names one channel for each application. A path of
   * a server (also an address that starts with `/` when the file names no
   * server), and a channel with no known address, belongs to this
   * application, so its name starts with the title.
   */
  const add = (address, key, channel, predicate, nodes) => {
    const shared =
      typeof address === "string" &&
      !isPath &&
      (servers.length > 0 || !address.startsWith("/"))
    const text = safeText(typeof address === "string" ? address : key, ADDRESS)
    const name = shared ? text : text && title && `${title} ${text}`
    if (
      !name ||
      name.length > 200 ||
      !/[a-z0-9]/i.test(name) ||
      DENIED_HEADINGS.some((pattern) => pattern.test(name))
    ) {
      unnamed++
      return
    }
    // Channels of one document can have the same address: they are one use.
    const use = `${predicate} ${name}`
    const same = uses.get(use)
    if (same) {
      for (const node of nodes) same.nodes.push(node)
      return
    }
    const purpose = [own(channel, "summary"), own(channel, "description")]
      .map((raw) => cleanPurpose(raw))
      .find((text) => text && !looksLikeInstruction(text))
    uses.set(use, {
      name,
      predicate,
      nodes: [...nodes],
      summary: purpose ?? null,
    })
  }

  const channels = resolve(file, own(document, "channels") ?? {})
  if (versionOf(document).startsWith("2.")) {
    for (const [address, item] of Object.entries(channels?.value ?? {})) {
      const channel = resolve(channels.file, item)
      // 2.x gives the view of the client: it subscribes to what the
      // application sends, and it publishes what the application receives.
      const operations = [
        ["subscribe", "PRODUCES_TO"],
        ["publish", "CONSUMES_FROM"],
      ].filter(([key]) => isMap(own(channel?.value, key)))
      for (const [key, predicate] of operations) {
        const operation = resolve(channel.file, own(channel.value, key))
        const message = own(operation?.value, "message")
        const oneOf = own(message, "oneOf")
        add(
          address,
          null,
          channel.value,
          predicate,
          Array.isArray(oneOf)
            ? list(operation.file, oneOf)
            : message
              ? list(operation.file, [message])
              : [],
        )
      }
      if (!operations.length) add(address, null, channel?.value, null, [])
    }
  } else {
    const used = new Set()
    const addChannel = (at, node, predicate, messages) => {
      const channel = resolve(at, node)
      if (!channel) return
      used.add(channel.value)
      add(
        own(channel.value, "address"),
        channel.key,
        channel.value,
        predicate,
        messages.length
          ? messages
          : entries(channel.file, own(channel.value, "messages")),
      )
    }
    const operations = resolve(file, own(document, "operations") ?? {})
    for (const node of Object.values(operations?.value ?? {})) {
      const operation = resolve(operations.file, node)
      const action = own(operation?.value, "action")
      if (action !== "send" && action !== "receive") continue
      // 3.x gives the view of the application itself.
      const [predicate, opposite] =
        action === "send"
          ? ["PRODUCES_TO", "CONSUMES_FROM"]
          : ["CONSUMES_FROM", "PRODUCES_TO"]
      addChannel(
        operation.file,
        own(operation.value, "channel"),
        predicate,
        list(operation.file, own(operation.value, "messages")),
      )
      // The reply goes the other way.
      const replyNode = own(operation.value, "reply")
      const reply = replyNode ? resolve(operation.file, replyNode) : null
      if (own(reply?.value, "channel"))
        addChannel(
          reply.file,
          own(reply.value, "channel"),
          opposite,
          list(reply.file, own(reply.value, "messages")),
        )
    }
    for (const { at, node, key } of entries(channels?.file, channels?.value)) {
      const channel = resolve(at, node, key)
      if (channel && !used.has(channel.value))
        add(
          own(channel.value, "address"),
          key,
          channel.value,
          null,
          entries(channel.file, own(channel.value, "messages")),
        )
    }
  }
  const found = [...uses.values()].map(({ nodes, ...use }) => ({
    ...use,
    messages: messageText(nodes),
  }))
  if (unread)
    skipped.push({
      path: file,
      reason: `${unread} references are not read: a URL, a file outside the repository, a missing target, or a cycle`,
    })
  if (unnamed)
    skipped.push({
      path: file,
      reason: `${unnamed} channels have no name that the script can write`,
    })
  return { file, title, uses: found }
}
