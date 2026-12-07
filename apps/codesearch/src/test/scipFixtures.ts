/**
 * SCIP index bytes as an index run can write them, also hostile ones, for
 * the tests of the SCIP readers. Each builder gives one top-level field of
 * an index; an index is the concatenation of its fields.
 */
import { Writer } from "protobufjs"

/** A top-level entry: a document (field 2) or an external symbol (3). */
export function scipEntry(field: 2 | 3, body: Uint8Array): Uint8Array {
  return Writer.create()
    .uint32((field << 3) | 2)
    .bytes(body)
    .finish()
}

function pathField(path: string): Uint8Array {
  return Writer.create()
    .uint32((1 << 3) | 2)
    .string(path)
    .finish()
}

/**
 * A document with `count` definitions, each with a range and a symbol. Each
 * path of `morePaths` is one more path field after the occurrences.
 */
export function definitionsDocument(
  path: string,
  count: number,
  ...morePaths: string[]
): Uint8Array {
  const writer = Writer.create()
    .uint32((1 << 3) | 2)
    .string(path)
  for (let line = 0; line < count; line++) {
    writer.uint32((2 << 3) | 2).fork()
    writer
      .uint32((1 << 3) | 2)
      .fork()
      .int32(line)
      .int32(4)
      .int32(20)
      .ldelim()
    writer
      .uint32((2 << 3) | 2)
      .string(`scip-go gomod example v1 ${path}/f${line}().`)
    writer.uint32(3 << 3).int32(1)
    writer.ldelim()
  }
  for (const morePath of morePaths) writer.uint32((1 << 3) | 2).string(morePath)
  return scipEntry(2, writer.finish())
}

/** A document with `count` empty occurrences (2 bytes each on the wire). */
export function emptyOccurrencesDocument(
  path: string,
  count: number,
): Uint8Array {
  const occurrences = Buffer.alloc(count * 2)
  for (let at = 0; at < occurrences.length; at += 2) occurrences[at] = 0x12
  return scipEntry(2, Buffer.concat([pathField(path), occurrences]))
}

/** A document with one occurrence whose packed range has `count` values. */
export function packedRangeDocument(path: string, count: number): Uint8Array {
  const writer = Writer.create()
    .uint32((1 << 3) | 2)
    .string(path)
  writer
    .uint32((2 << 3) | 2)
    .fork()
    .uint32((1 << 3) | 2)
    .fork()
  for (let at = 0; at < count; at++) writer.int32(1)
  writer.ldelim().ldelim()
  return scipEntry(2, writer.finish())
}

/** An external symbol with `count` empty documentation strings. */
export function documentedSymbol(symbol: string, count: number): Uint8Array {
  const strings = Buffer.alloc(count * 2)
  for (let at = 0; at < strings.length; at += 2) strings[at] = 0x1a
  return scipEntry(3, Buffer.concat([pathField(symbol), strings]))
}

/** `count` empty external symbols (2 bytes each on the wire). */
export function emptyExternalSymbols(count: number): Buffer {
  const entries = Buffer.alloc(count * 2)
  for (let at = 0; at < entries.length; at += 2) entries[at] = 0x1a
  return entries
}
