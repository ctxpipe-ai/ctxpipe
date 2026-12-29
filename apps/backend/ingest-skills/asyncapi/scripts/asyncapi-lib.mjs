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
} from "../../discover-roots/scripts/roots-lib.mjs"

const MAX_FILE_BYTES = 4 * 1024 * 1024
/** The text that one run parses. A file after this limit is skipped. */
const MAX_RUN_BYTES = 32 * 1024 * 1024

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

/** A URL of any scheme, also of a broker (`amqps://`, `mqtt://`). */
const SCHEME_URL = /[a-z][a-z0-9+.-]*:\/\/\S*/gi

/** `text` when it has the pattern and the host validator accepts it, else null. */
function safeText(text, pattern) {
  if (typeof text !== "string") return null
  const clean = text.trim()
  return pattern.test(clean) &&
    !looksLikeInstruction(clean) &&
    clean.search(EXTERNAL_URL) === -1 &&
    clean.search(SCHEME_URL) === -1
    ? clean
    : null
}

const isMap = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const own = (value, key) =>
  value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? value[key]
    : undefined

/** A folder that no description file of the source is in. */
const ignored = (file) => {
  const dir = posix.dirname(file)
  return inTestFixture(file) || ignoredFolder(dir) || inTestFolder(dir)
}

/**
 * The tracked YAML and JSON files that hold the word `asyncapi`, and the
 * regular files of the tree (no symbolic link and no submodule): path to
 * { id, size }.
 */
function candidates(source) {
  const options = { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }
  const grep = spawnSync(
    "git",
    [
      ...["-C", source, "grep", "--cached", "-l", "-z", "-w", "-F", "asyncapi"],
      ...["--", "*.yaml", "*.yml", "*.json"],
    ],
    options,
  )
  // 1: no file has the word.
  if (grep.error || grep.status > 1)
    throw new Error(`git grep failed: ${grep.stderr}`)
  const regular = new Map()
  for (const line of execFileSync(
    "git",
    ["-C", source, "ls-tree", "-r", "-l", "-z", "HEAD"],
    options,
  ).split("\0")) {
    const tab = line.indexOf("\t")
    const [mode, , id, size] = line.slice(0, tab).split(/ +/)
    if (mode?.startsWith("100"))
      regular.set(line.slice(tab + 1), { id, size: Number(size) })
  }
  const found = grep.stdout.split("\0").filter((file) => regular.has(file))
  return { found: found.sort(), regular }
}

/**
 * The applications that the AsyncAPI files of the source describe, and the
 * files that the script could not read in full:
 * { applications: [{ file, title, uses }], incomplete: Set<file> }, with
 * `uses` as [{ name, predicate, messages, summary }]. `name` is the name of
 * the Stream. `predicate` is null for a channel with no operation. `skipped`
 * gets each file and each count that the script left out.
 */
export function findApplications(source, skipped) {
  const { found, regular } = candidates(source)
  // The script does not parse an ignored file, so that it uses nothing of the
  // limit of a run.
  const left = found.filter(ignored)
  for (const { path, reason } of testFixtureSkips(left))
    skipped.push({ path, reason })
  const other = left.filter((file) => !inTestFixture(file)).length
  if (other)
    skipped.push({
      path: null,
      reason: `${other} files with the word asyncapi are in a vendored, hidden, generated, test, or example folder, and are not read`,
    })
  const read = documentReader(source, regular)
  const applications = []
  const incomplete = new Set()
  for (const file of found.filter((f) => !ignored(f))) {
    const { value, problem, named } = read(file)
    if (problem) {
      incomplete.add(file)
      // A file that only holds the word somewhere is not an AsyncAPI file.
      if (named)
        skipped.push({ path: safePath(file) ? file : null, reason: problem })
      continue
    }
    const version = versionOf(value)
    if (!version) continue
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
    applications.push(
      readApplication(
        file,
        value,
        (target) => {
          const document = read(target)
          if (document.problem) incomplete.add(file)
          return document.value
        },
        regular,
        skipped,
      ),
    )
  }
  return { applications, incomplete }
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
 * top-level `asyncapi` key, or when the script cannot know that. It reads one
 * file at a time, so it holds the text of one file, and it parses each file
 * once.
 */
function documentReader(source, regular) {
  const documents = new Map()
  let room = MAX_RUN_BYTES
  const load = (file) => {
    const { id, size } = regular.get(file)
    if (size > MAX_FILE_BYTES)
      return {
        problem: `The file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MiB`,
        named: true,
      }
    if (size > room)
      return {
        problem: `The files before it use the ${MAX_RUN_BYTES / 1024 / 1024} MiB that the script reads in one run`,
        named: true,
      }
    room -= size
    const text = execFileSync("git", ["-C", source, "cat-file", "blob", id], {
      encoding: "utf8",
      maxBuffer: MAX_FILE_BYTES + 1,
    })
    const named = /^\s*\{?\s*["']?asyncapi["']?\s*:/m.test(text)
    if (/\.json$/i.test(file)) {
      try {
        return { value: JSON.parse(text) }
      } catch {
        return { problem: "The file is not valid JSON", named }
      }
    }
    const read = readYamlDocuments(text, {
      maxBytes: MAX_FILE_BYTES,
      maxAliases: 100,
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

/** The parts of a document that the script does not write. */
const PRIVATE_PARTS = new Set([
  ...["info", "contact", "license", "servers", "security", "securitySchemes"],
  ...["example", "examples", "default", "bindings", "payload", "headers"],
  ...["schemas", "externalDocs"],
])
/** The keys of these maps are names, so a channel can have the name `default`. */
const NAME_MAPS = new Set(["channels", "messages", "operations", "replies"])

/** The pointer goes into a part that the script does not write. */
const isPrivate = (parts) =>
  parts.some(
    (part, i) => PRIVATE_PARTS.has(part) && !NAME_MAPS.has(parts[i - 1]),
  )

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

/**
 * The uses of the channels of one document. `read(file)` gives the value of
 * another document of the tree.
 */
function readApplication(file, document, read, regular, skipped) {
  let unread = 0
  /**
   * { file, value, key } of a node after its `$ref`s, or null. `key` is the
   * last name of the last `$ref`, else the given key. `server` allows a `$ref`
   * to a server, of which the script reads only the protocol.
   */
  const resolve = (at, node, key = null, server = false) => {
    let current = { file: at, value: node, key }
    for (let hop = 0; hop <= 32; hop++) {
      if (!isMap(current.value)) return null
      const ref = own(current.value, "$ref")
      if (ref === undefined) return current
      const target =
        typeof ref === "string" ? refTarget(current.file, ref) : null
      if (
        !target ||
        !regular.has(target.file) ||
        (target.file !== file && ignored(target.file)) ||
        (!server && isPrivate(target.parts))
      )
        break
      let value = target.file === file ? document : read(target.file)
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
    // A URL, a file outside the tree or in an ignored folder, a part that the
    // script does not write, a missing target, or a cycle.
    unread++
    return null
  }

  const title = safeText(
    own(resolve(file, own(document, "info") ?? {})?.value, "title"),
    TITLE,
  )
  const servers = Object.values(
    resolve(file, own(document, "servers") ?? {}, null, true)?.value ?? {},
  ).map((server) => own(resolve(file, server, null, true)?.value, "protocol"))
  const isPath =
    servers.length > 0 &&
    servers.every(
      (p) => typeof p === "string" && PATH_PROTOCOLS.has(p.toLowerCase()),
    )

  /**
   * Add the names of the messages of a map or a list to a use. The names of
   * one use stay below 2 KiB, and `more` counts the others. More than one
   * operation can have the same map or list: the script reads it once.
   */
  const addMessages = (use, at, messages) => {
    if (!messages || typeof messages !== "object" || use.read.has(messages))
      return
    use.read.add(messages)
    const isList = Array.isArray(messages)
    const keys = Object.keys(messages)
    for (const [i, key] of keys.entries()) {
      if (use.room <= 0) {
        use.more += keys.length - i
        return
      }
      // A message whose `$ref` is not read keeps its key in the channel.
      const ownKey = isList ? null : key
      const message = resolve(at, messages[key], ownKey)
      const name =
        safeText(own(message?.value, "name"), MESSAGE) ??
        safeText(message ? message.key : ownKey, MESSAGE)
      // Each message uses some of the limit, so that it also bounds the time.
      use.room -= 8 + (name?.length ?? 0)
      if (name) use.names.add(name)
    }
  }

  const uses = new Map()
  let unnamed = 0
  /**
   * An address on a broker names one channel for each application. A path of
   * a server (also an address that starts with `/` when the file names no
   * server), and a channel with no known address, belongs to this
   * application, so its name starts with the title.
   */
  const add = (address, key, channel, predicate, at, messages) => {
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
    const id = `${predicate} ${name}`
    if (!uses.has(id)) {
      // Only the start of a long text: the summary has 300 characters.
      const summary = [own(channel, "summary"), own(channel, "description")]
        .filter((raw) => typeof raw === "string")
        .map((raw) =>
          cleanPurpose(raw.slice(0, 2048))
            ?.replace(SCHEME_URL, "")
            .replace(/\s+/g, " ")
            .trim(),
        )
        .find((text) => text && !looksLikeInstruction(text))
      uses.set(id, {
        name,
        predicate,
        summary: summary ?? null,
        names: new Set(),
        room: 2 * 1024,
        more: 0,
        read: new Set(),
      })
    }
    addMessages(uses.get(id), at, messages)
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
          operation?.file,
          Array.isArray(oneOf) ? oneOf : message ? [message] : null,
        )
      }
      if (!operations.length)
        add(address, null, channel?.value, null, null, null)
    }
  } else {
    const used = new Set()
    const addChannel = (at, node, predicate, list) => {
      const channel = resolve(at, node)
      // With no list, the operation has each message of its channel.
      const messages = Array.isArray(list) && list.length ? list : null
      if (!channel) return
      used.add(channel.value)
      add(
        own(channel.value, "address"),
        channel.key,
        channel.value,
        predicate,
        messages ? at : channel.file,
        messages ?? own(channel.value, "messages"),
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
        own(operation.value, "messages"),
      )
      // The reply goes the other way.
      const replyNode = own(operation.value, "reply")
      const reply = replyNode ? resolve(operation.file, replyNode) : null
      if (own(reply?.value, "channel"))
        addChannel(
          reply.file,
          own(reply.value, "channel"),
          opposite,
          own(reply.value, "messages"),
        )
    }
    for (const [key, node] of Object.entries(channels?.value ?? {})) {
      const channel = resolve(channels.file, node, key)
      if (channel && !used.has(channel.value))
        add(
          own(channel.value, "address"),
          key,
          channel.value,
          null,
          channel.file,
          own(channel.value, "messages"),
        )
    }
  }
  if (unread)
    skipped.push({
      path: file,
      reason: `${unread} references are not read: a URL, a file or a part that the script does not read, a missing target, or a cycle`,
    })
  if (unnamed)
    skipped.push({
      path: file,
      reason: `${unnamed} channels have no name that the script can write`,
    })
  return {
    file,
    title,
    uses: [...uses.values()].map(
      ({ name, predicate, summary, names, more }) => ({
        name,
        predicate,
        summary,
        messages: `${[...names].map((n) => `\`${n}\``).join(", ")}${more ? `, and ${more} more` : ""}`,
      }),
    ),
  }
}
