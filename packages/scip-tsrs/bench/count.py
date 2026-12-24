"""Counts the documents, occurrences and symbols of a SCIP index.

Usage: count.py <index.scip> <counts.json>

It reads the protobuf wire format directly, so it needs no SCIP library.
An index file can hold more than one `Index` message one after the other
(scip-typescript writes one for each document). Such messages merge, so the
script reads the top-level fields of the whole file as one message.

The fields of scip.proto that it reads:
  Index:    documents = 2, external_symbols = 3
  Document: relative_path = 1, occurrences = 2, symbols = 3
"""

import json
import mmap
import os
import sys


def read_varint(buf, i):
    result = 0
    shift = 0
    while True:
        byte = buf[i]
        i += 1
        result |= (byte & 0x7F) << shift
        if byte < 0x80:
            return result, i
        shift += 7


def fields(buf, start, end):
    """Yields (field number, start, end) of each length-delimited field."""
    i = start
    while i < end:
        key, i = read_varint(buf, i)
        number, wire_type = key >> 3, key & 7
        if wire_type == 0:
            _, i = read_varint(buf, i)
        elif wire_type == 1:
            i += 8
        elif wire_type == 5:
            i += 4
        elif wire_type == 2:
            length, i = read_varint(buf, i)
            yield number, i, i + length
            i += length
        else:
            raise ValueError(f"wire type {wire_type} at byte {i}")


def count(path):
    counts = {
        "indexBytes": os.path.getsize(path),
        "documents": 0,
        "occurrences": 0,
        "symbols": 0,
        "externalSymbols": 0,
        "svelteDocuments": 0,
    }
    if counts["indexBytes"] == 0:
        return counts
    with open(path, "rb") as file, mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as buf:
        for number, start, end in fields(buf, 0, len(buf)):
            if number == 3:
                counts["externalSymbols"] += 1
            elif number == 2:
                counts["documents"] += 1
                for field, field_start, field_end in fields(buf, start, end):
                    if field == 2:
                        counts["occurrences"] += 1
                    elif field == 3:
                        counts["symbols"] += 1
                    elif field == 1 and buf[field_start:field_end].endswith(b".svelte"):
                        counts["svelteDocuments"] += 1
    return counts


if __name__ == "__main__":
    index_path, counts_path = sys.argv[1], sys.argv[2]
    with open(counts_path, "w", encoding="utf-8") as out:
        json.dump(count(index_path), out)
