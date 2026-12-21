/**
 * The secret scrub of the files that we publish (`runner/publish.py`): a JSON
 * list of texts on stdin, and the list of the clean texts on stdout. One scan
 * reads all texts, because each start of the binary takes time.
 */
import { text as read } from "node:stream/consumers"

import { scrubKeys } from "./scrub.ts"

const texts: string[] = JSON.parse(await read(process.stdin))
// A control character that separates records; no text of a source has it.
const separator = "\n\u001e\n"
const clean = scrubKeys(texts.join(separator)).split(separator)
if (clean.length !== texts.length)
  throw new Error("The scrub did not give each text back.")
process.stdout.write(JSON.stringify(clean))
