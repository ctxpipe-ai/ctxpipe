import { open, realpath } from "node:fs/promises"
import { isAbsolute, relative, resolve, sep } from "node:path"

import { parse, Reader, Type, Writer } from "protobufjs"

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
`).root.resolveAll()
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
 * root that it indexes, not to the checkout. Like the merge, it drops each
 * entry that `checkedScipFields` drops, and it copies the kept bytes in
 * parts, with no list of the fields of a document. The prefix makes the
 * output larger than the input, so it keeps the fields that fit in
 * `limits.fileBytes` on the output, in order, and drops the rest.
 */
export function prefixScipDocumentPaths(
  bytes: Uint8Array,
  prefix: string,
  /** Only a test sets other limits. */
  limits: typeof SCIP_LIMITS = SCIP_LIMITS,
): Uint8Array {
  const chunks: Buffer[] = []
  const parts: Uint8Array[] = []
  let outputBytes = 0
  for (const { field, raw, body, dropped } of checkedScipFields(
    bytes,
    undefined,
    limits,
  )) {
    if (dropped) continue
    let part = raw
    if (field === 2 && body) {
      // A kept document has at most one path field.
      for (const inner of scipIndexFields(body)) {
        if (inner.field !== 1 || !inner.body) continue
        const start = inner.raw.byteOffset - body.byteOffset
        part = Writer.create()
          .uint32((2 << 3) | 2)
          .bytes(
            Buffer.concat([
              body.subarray(0, start),
              Writer.create()
                .uint32((1 << 3) | 2)
                .string(`${prefix}/${new TextDecoder().decode(inner.body)}`)
                .finish(),
              body.subarray(start + inner.raw.byteLength),
            ]),
          )
          .finish()
        break
      }
    }
    outputBytes += part.byteLength
    if (outputBytes > limits.fileBytes) break
    parts.push(part)
    if (parts.length >= 4096) {
      chunks.push(Buffer.concat(parts))
      parts.length = 0
    }
  }
  chunks.push(Buffer.concat(parts))
  return Buffer.concat(chunks)
}

/** Decode one `Document` (field 2) or external `SymbolInformation` (3). */
export function decodeScipField(field: 2 | 3, body: Uint8Array): object {
  const message = field === 2 ? scipDocumentMessage : scipSymbolMessage
  return message.toObject(message.decode(body), { arrays: true })
}

/**
 * The decode budget of SCIP data. An index run executes repository code, so
 * a SCIP file is hostile data (ADR-081, decision 2), and codesearch decodes
 * it in the process that serves all organizations (8 GiB on hosted). The
 * budget is an estimate of the heap that a decode makes: 256 bytes for each
 * message (also each entry of the index), 32 bytes for each other value (a
 * number, also in a packed field, or a string), and the bytes of the entry
 * on the wire. In Node, an empty message costs about 250 bytes and a value
 * about 31. The largest index that we know is the Go index of kubernetes:
 * 465 MB on the wire, about 3.0 GB of estimate, and 56 MB of estimate for
 * its largest document.
 */
export const SCIP_LIMITS = {
  /** A SCIP file that codesearch reads whole: a shard or a merged index. */
  fileBytes: 1024 ** 3,
  /** The estimate of one entry: a reader drops an entry above it. */
  entryHeapBytes: 128 * 1024 ** 2,
  /**
   * The estimate of all entries of one index: a reader keeps the entries
   * that fit, in order, and drops the rest.
   */
  indexHeapBytes: 4 * 1024 ** 3,
}

/**
 * Adds the decode estimate of `bytes`, a message of `type`, to `heap`, with
 * no object decode. False when a field that holds one value occurs again
 * (the decoder keeps the last value, but a check that reads the wire can
 * read the first value), or when `heap.bytes` passes `limit`. Throws on
 * malformed framing, and on a known field with another wire type.
 */
function estimateMessage(
  bytes: Uint8Array,
  type: Type,
  heap: { bytes: number },
  limit: number,
): boolean {
  heap.bytes += 256
  if (heap.bytes > limit) return false
  const reader = Reader.create(bytes)
  const seen = new Set<number>()
  while (reader.pos < reader.len) {
    const tag = reader.uint32()
    const field = type.fieldsById[tag >>> 3]
    if (!field) {
      reader.skipType(tag & 7)
      continue
    }
    if (!field.repeated) {
      if (seen.has(field.id)) return false
      seen.add(field.id)
    }
    const nested =
      field.resolvedType instanceof Type ? field.resolvedType : undefined
    const delimited = nested !== undefined || field.type === "string"
    if (field.repeated && !delimited && (tag & 7) === 2) {
      const packed = Reader.create(reader.bytes())
      while (packed.pos < packed.len) {
        packed.uint64()
        heap.bytes += 32
        if (heap.bytes > limit) return false
      }
    } else if ((tag & 7) !== (delimited ? 2 : 0)) {
      throw new Error("A SCIP field has a wrong wire type")
    } else if (nested) {
      if (!estimateMessage(reader.bytes(), nested, heap, limit)) return false
    } else {
      reader.skipType(tag & 7)
      heap.bytes += 32
    }
    if (heap.bytes > limit) return false
  }
  return true
}

/**
 * The top-level fields of an index, as `scipIndexFields` gives them, with
 * the decode budget. `dropped` is true for a field that no reader may keep:
 * - an entry (a document, field 2, or an external symbol, field 3) whose
 *   estimate passes `limits.entryHeapBytes`, or with a field that holds one
 *   value (for example the path) more than once;
 * - each field from the first field that does not fit in
 *   `limits.indexHeapBytes` (the estimate of the entries) or in
 *   `limits.fileBytes` (the wire bytes, so that a merged index stays
 *   readable) with the fields before it.
 * `budget` holds the totals of the kept fields; a merge gives the same
 * `budget` for each shard. Throws when the index is malformed.
 */
export function* checkedScipFields(
  bytes: Uint8Array,
  budget: { heapBytes: number; wireBytes: number; full?: boolean } = {
    heapBytes: 0,
    wireBytes: 0,
  },
  limits: typeof SCIP_LIMITS = SCIP_LIMITS,
): Generator<{
  field: number
  raw: Uint8Array
  body?: Uint8Array
  dropped: boolean
}> {
  for (const { field, raw, body } of scipIndexFields(bytes)) {
    const heap = { bytes: 0 }
    if (body && (field === 2 || field === 3)) {
      heap.bytes = body.byteLength
      if (
        !budget.full &&
        !estimateMessage(
          body,
          field === 2 ? scipDocumentMessage : scipSymbolMessage,
          heap,
          limits.entryHeapBytes,
        )
      ) {
        yield { field, raw, body, dropped: true }
        continue
      }
    }
    if (
      budget.heapBytes + heap.bytes > limits.indexHeapBytes ||
      budget.wireBytes + raw.byteLength > limits.fileBytes
    )
      budget.full = true
    if (!budget.full) {
      budget.heapBytes += heap.bytes
      budget.wireBytes += raw.byteLength
    }
    yield { field, raw, body, dropped: budget.full === true }
  }
}

/**
 * Throws when a SCIP index is malformed, decoding one document at a time so
 * a large shard never becomes one object tree. It decodes only the entries
 * that `checkedScipFields` keeps: the merge drops the others.
 */
export function assertScipIndex(bytes: Uint8Array): void {
  for (const { field, body, dropped } of checkedScipFields(bytes)) {
    if (!dropped && body && (field === 2 || field === 3)) {
      ;(field === 2 ? scipDocumentMessage : scipSymbolMessage).decode(body)
    }
  }
}

/**
 * Field 1 of a document (its path) or of a symbol (its name). Only for an
 * entry that `checkedScipFields` keeps: it has one field 1, so this is the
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
 * document per path, and external symbol per name win. Each field that
 * `checkedScipFields` drops (one budget for all shards) is dropped, so the
 * merged index fits the limits of a reader. With `checkoutPath`, documents
 * whose path is absolute, ends outside the checkout or has a `.git` segment
 * are dropped too. The result counts all dropped fields.
 */
export async function mergeScipShardFiles(
  shardPaths: readonly string[],
  outputPath: string,
  options: {
    dedupe: boolean
    checkoutPath?: string
    /** Only a test sets other limits. */
    limits?: typeof SCIP_LIMITS
  },
): Promise<{ droppedEntries: number }> {
  let droppedEntries = 0
  const seen = new Set<string>()
  const budget = { heapBytes: 0, wireBytes: 0 }
  const limits = options.limits ?? SCIP_LIMITS
  const { checkoutPath } = options
  const realCheckoutPath = checkoutPath ? await realpath(checkoutPath) : ""
  const output = await open(outputPath, "w")
  try {
    for (const shardPath of shardPaths) {
      const bytes = await readJobOutputFile(shardPath, limits.fileBytes)
      if (bytes.byteLength === 0)
        throw new Error(`Empty SCIP shard: ${shardPath}`)
      // Written in parts, so that many small entries hold no large list.
      const kept: Uint8Array[] = []
      try {
        for (const { field, raw, body, dropped } of checkedScipFields(
          bytes,
          budget,
          limits,
        )) {
          if (
            dropped ||
            (checkoutPath &&
              field === 2 &&
              body &&
              !(await documentInsideCheckout(
                checkoutPath,
                realCheckoutPath,
                firstString(body) ?? "",
              )))
          ) {
            droppedEntries++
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
          if (kept.length >= 4096) {
            await output.write(Buffer.concat(kept))
            kept.length = 0
          }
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
  return { droppedEntries }
}
