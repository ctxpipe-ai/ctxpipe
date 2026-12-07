import { open, realpath } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"

import { parse, Reader, Writer } from "protobufjs"

import { hasGitSegment, readJobOutputFile } from "../repositories/paths.js"

type ScipWireIndex = {
  documents?: object[]
  externalSymbols?: object[]
}

// Wire-compatible subset of the official schema:
// https://github.com/scip-code/scip/blob/main/scip.proto
const scipSchema = parse(`
  syntax = "proto3";
  package scip;

  message Index {
    repeated Document documents = 2;
    repeated SymbolInformation external_symbols = 3;
  }

  message Document {
    string relative_path = 1;
    repeated Occurrence occurrences = 2;
    repeated SymbolInformation symbols = 3;
  }

  message SymbolInformation {
    string symbol = 1;
    repeated string documentation = 3;
    repeated Relationship relationships = 4;
    int32 kind = 5;
    string display_name = 6;
    string enclosing_symbol = 8;
  }

  message Relationship {
    string symbol = 1;
    bool is_reference = 2;
    bool is_implementation = 3;
    bool is_type_definition = 4;
    bool is_definition = 5;
  }

  message SingleLineRange {
    int32 line = 1;
    int32 start_character = 2;
    int32 end_character = 3;
  }

  message MultiLineRange {
    int32 start_line = 1;
    int32 start_character = 2;
    int32 end_line = 3;
    int32 end_character = 4;
  }

  message Occurrence {
    repeated int32 range = 1 [packed = true];
    string symbol = 2;
    int32 symbol_roles = 3;
    int32 syntax_kind = 5;
    repeated int32 enclosing_range = 7 [packed = true];
    SingleLineRange single_line_range = 8;
    MultiLineRange multi_line_range = 9;
    SingleLineRange single_line_enclosing_range = 10;
    MultiLineRange multi_line_enclosing_range = 11;
  }
`).root
const scipIndexMessage = scipSchema.lookupType("scip.Index")
const scipDocumentMessage = scipSchema.lookupType("scip.Document")
const scipSymbolMessage = scipSchema.lookupType("scip.SymbolInformation")

export function decodeScipIndex(bytes: Uint8Array): ScipWireIndex {
  return scipIndexMessage.toObject(scipIndexMessage.decode(bytes), {
    arrays: true,
  }) as ScipWireIndex
}

export function encodeScipIndex(index: ScipWireIndex): Uint8Array {
  return scipIndexMessage.encode(scipIndexMessage.fromObject(index)).finish()
}

/**
 * Top-level `Index` fields one at a time: `raw` is the whole field on the
 * wire and `body` a length-delimited field's payload (a `Document` for field
 * 2, an external `SymbolInformation` for 3). Throws on malformed framing.
 */
export function* scipIndexFields(
  bytes: Uint8Array,
): Generator<{ field: number; raw: Uint8Array; body?: Uint8Array }> {
  const reader = Reader.create(bytes)
  while (reader.pos < reader.len) {
    const start = reader.pos
    const tag = reader.uint32()
    const body = (tag & 7) === 2 ? reader.bytes() : undefined
    if (body === undefined) reader.skipType(tag & 7)
    yield { field: tag >>> 3, raw: bytes.subarray(start, reader.pos), body }
  }
}

/**
 * Put `prefix/` before the relative path of each document, and keep all
 * other bytes as they are. rust-analyzer writes the paths relative to the
 * root that it indexes, not to the checkout.
 */
export function prefixScipDocumentPaths(
  bytes: Uint8Array,
  prefix: string,
): Uint8Array {
  const parts: Uint8Array[] = []
  for (const { field, raw, body } of scipIndexFields(bytes)) {
    if (field !== 2 || !body) {
      parts.push(raw)
      continue
    }
    const document = [...scipIndexFields(body)].map((part) =>
      part.field === 1 && part.body
        ? Writer.create()
            .uint32((1 << 3) | 2)
            .string(`${prefix}/${new TextDecoder().decode(part.body)}`)
            .finish()
        : part.raw,
    )
    parts.push(
      Writer.create()
        .uint32((2 << 3) | 2)
        .bytes(Buffer.concat(document))
        .finish(),
    )
  }
  return Buffer.concat(parts)
}

/** Decode one `Document` (field 2) or external `SymbolInformation` (3). */
export function decodeScipField(field: 2 | 3, body: Uint8Array): object {
  const message = field === 2 ? scipDocumentMessage : scipSymbolMessage
  return message.toObject(message.decode(body), { arrays: true })
}

/**
 * The decode budget of SCIP data. An index run executes repository code, so
 * a SCIP file is hostile data (ADR-081, decision 2), and codesearch decodes
 * it in the process that serves all organizations (8 GiB on hosted). A
 * nested message of 2 bytes on the wire costs about 120 to 250 bytes of
 * heap when it decodes. The largest index that we know is the Go index of
 * kubernetes: 465 MB, 5.3 million occurrences, and its largest document has
 * 5.3 MB and about 124,000 nested messages.
 */
export const SCIP_LIMITS = {
  /** A SCIP file that codesearch reads whole: a shard or a merged index. */
  fileBytes: 1024 ** 3,
  /** One document or external symbol on the wire. */
  documentBytes: 16 * 1024 ** 2,
  /** The nested messages of one document: about 125 MB of heap at most. */
  documentMessages: 500_000,
  /** The nested messages of all documents of one graph index. */
  indexMessages: 8_000_000,
}

/**
 * The wire shape of each message of the schema above: for each known field,
 * its wire type, if it holds more than one value, and its nested message.
 */
type WireMessage = Record<
  number,
  { wire: 0 | 2; repeated?: boolean; packed?: boolean; message?: WireMessage }
>

const varint = { wire: 0 } as const
const text = { wire: 2 } as const
const packed = { wire: 2, repeated: true, packed: true } as const
const singleLineRange: WireMessage = { 1: varint, 2: varint, 3: varint }
const multiLineRange: WireMessage = {
  1: varint,
  2: varint,
  3: varint,
  4: varint,
}
const symbolWire: WireMessage = {
  1: text,
  3: { wire: 2, repeated: true },
  4: {
    wire: 2,
    repeated: true,
    message: { 1: text, 2: varint, 3: varint, 4: varint, 5: varint },
  },
  5: varint,
  6: text,
  8: text,
}
const documentWire: WireMessage = {
  1: text,
  2: {
    wire: 2,
    repeated: true,
    message: {
      1: packed,
      2: text,
      3: varint,
      5: varint,
      7: packed,
      8: { wire: 2, message: singleLineRange },
      9: { wire: 2, message: multiLineRange },
      10: { wire: 2, message: singleLineRange },
      11: { wire: 2, message: multiLineRange },
    },
  },
  3: { wire: 2, repeated: true, message: symbolWire },
}

/**
 * Counts the nested messages of `bytes` on the wire into `count`, with no
 * object decode. False when a field that holds one value occurs again (the
 * decoder keeps the last value, a check that reads the wire the first), or
 * when the count passes `limit`. Throws on malformed framing, and on a known
 * field with another wire type.
 */
function walkWire(
  bytes: Uint8Array,
  shape: WireMessage,
  count: { messages: number },
  limit: number,
): boolean {
  const reader = Reader.create(bytes)
  const seen = new Set<number>()
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const known = shape[tag >>> 3]
    if (!known) {
      reader.skipType(tag & 7)
      continue
    }
    if (!known.repeated) {
      if (seen.has(tag >>> 3)) return false
      seen.add(tag >>> 3)
    }
    // A packed field can also come as one value with its own tag.
    const wire = known.packed && (tag & 7) === 0 ? 0 : known.wire
    if ((tag & 7) !== wire) throw new Error("A SCIP field has a wrong type")
    if (wire === 0) {
      reader.uint64()
      continue
    }
    const body = reader.bytes()
    if (!known.message) continue
    count.messages += 1
    if (count.messages > limit) return false
    if (!walkWire(body, known.message, count, limit)) return false
  }
  return true
}

/**
 * Checks one document (index field 2) or external symbol (field 3) on the
 * wire before a decode. Gives its count of nested messages, or `undefined`
 * when no reader may decode it: it is above the budget of a document, or a
 * field that holds one value (for example the path) occurs more than once.
 * Throws when it is malformed.
 */
export function checkScipEntry(
  field: 2 | 3,
  body: Uint8Array,
): number | undefined {
  if (body.byteLength > SCIP_LIMITS.documentBytes) return undefined
  const count = { messages: 0 }
  return walkWire(
    body,
    field === 2 ? documentWire : symbolWire,
    count,
    SCIP_LIMITS.documentMessages,
  )
    ? count.messages
    : undefined
}

/**
 * Throws when a SCIP index is malformed, decoding one document at a time so
 * a large shard never becomes one object tree. It does not decode a
 * document that `checkScipEntry` refuses: the merge drops it.
 */
export function assertScipIndex(bytes: Uint8Array): void {
  for (const { field, body } of scipIndexFields(bytes)) {
    if (
      body &&
      (field === 2 || field === 3) &&
      checkScipEntry(field, body) !== undefined
    ) {
      ;(field === 2 ? scipDocumentMessage : scipSymbolMessage).decode(body)
    }
  }
}

/**
 * Field 1 of a document (its path) or of a symbol (its name). Only for an
 * entry that `checkScipEntry` accepts: it has one field 1, so this is the
 * value that the decoder reads.
 */
function firstString(message: Uint8Array): string | undefined {
  const reader = Reader.create(message)
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    if (tag === ((1 << 3) | 2)) return reader.string()
    reader.skipType(tag & 7)
  }
  return undefined
}

/**
 * True when a document path stays inside the checkout and outside `.git`:
 * the path text is relative, does not climb out or have a `.git` segment,
 * and the real path of an existing file obeys the same rules.
 */
async function documentInsideCheckout(
  checkoutPath: string,
  realCheckoutPath: string,
  relativePath: string,
): Promise<boolean> {
  if (isAbsolute(relativePath)) return false
  const inside = (root: string, path: string) =>
    path === root || path.startsWith(`${root}${sep}`)
  const root = resolve(checkoutPath)
  const candidate = resolve(root, relativePath)
  if (!inside(root, candidate) || hasGitSegment(relative(root, candidate))) {
    return false
  }
  try {
    const real = await realpath(candidate)
    return (
      inside(realCheckoutPath, real) &&
      !hasGitSegment(relative(realCheckoutPath, real))
    )
  } catch (error) {
    return (error as { code?: string }).code === "ENOENT"
  }
}

/**
 * Merge SCIP shard files into `outputPath` one shard at a time without
 * decoding them. Language shards concatenate. With `dedupe` (TypeScript
 * projects, which re-index the projects they reference) the first metadata,
 * document per path, and external symbol per name win. A document or an
 * external symbol that `checkScipEntry` refuses is dropped. With
 * `checkoutPath`, documents whose path is absolute, ends outside the
 * checkout or has a `.git` segment are dropped too, and the result counts
 * all dropped entries.
 */
export async function mergeScipShardFiles(
  shardPaths: readonly string[],
  outputPath: string,
  options: { dedupe: boolean; checkoutPath?: string },
): Promise<{ droppedDocuments: number }> {
  let droppedDocuments = 0
  const seen = new Set<string>()
  const { checkoutPath } = options
  const realCheckoutPath = checkoutPath ? await realpath(checkoutPath) : ""
  const output = await open(outputPath, "w")
  try {
    for (const shardPath of shardPaths) {
      const bytes = await readJobOutputFile(shardPath, SCIP_LIMITS.fileBytes)
      if (bytes.byteLength === 0)
        throw new Error(`Empty SCIP shard: ${shardPath}`)
      const kept: Uint8Array[] = []
      try {
        for (const { field, raw, body } of scipIndexFields(bytes)) {
          if (
            body &&
            (field === 2 || field === 3) &&
            checkScipEntry(field, body) === undefined
          ) {
            droppedDocuments++
            continue
          }
          if (
            checkoutPath &&
            field === 2 &&
            body &&
            !(await documentInsideCheckout(
              checkoutPath,
              realCheckoutPath,
              firstString(body) ?? "",
            ))
          ) {
            droppedDocuments++
            continue
          }
          if (options.dedupe) {
            const key =
              field === 1
                ? "metadata"
                : body && (field === 2 || field === 3)
                  ? `${field}:${firstString(body)}`
                  : null
            if (key !== null && seen.has(key)) continue
            if (key !== null) seen.add(key)
          }
          kept.push(raw)
        }
      } catch (error) {
        throw new Error(
          `Malformed SCIP shard ${shardPath}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }
      await output.write(Buffer.concat(kept))
    }
  } finally {
    await output.close()
  }
  return { droppedDocuments }
}
