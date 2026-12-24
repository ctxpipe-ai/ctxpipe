// `pnpm start` runs this before Docker Compose. codesearch needs
// CODESEARCH_DATA_TOKEN, a value of the deploy that no older release knew
// (ADR-079, decision 9). When the .env of the current folder has no value
// for it, this writes a random one. It never changes a value that is there.
import { randomBytes } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"

const name = "CODESEARCH_DATA_TOKEN"
let text = ""
try {
  text = readFileSync(".env", "utf8")
} catch (error) {
  if (error.code !== "ENOENT") throw error
}
const line = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=(.*)$`, "gm")
// The last line for the name sets it. Only an empty value gets a new token:
// nothing, `""` or `''`, each with a comment or not. A `#` right after `=`
// starts a token that Compose reads, and a new token empties the cache.
const assigned = [...text.matchAll(line)].at(-1)
const empty = /^\s*(?:(?:""|'')\s*(?:#.*)?|\s#.*)?$/
if (!assigned || empty.test(assigned[1])) {
  const token = `${name}=${randomBytes(16).toString("hex")}`
  text =
    assigned === undefined
      ? `${text}${text && !text.endsWith("\n") ? "\n" : ""}${token}\n`
      : // Only the last line: an earlier value stays as it is.
        text.slice(0, assigned.index) +
        token +
        text.slice(assigned.index + assigned[0].length)
  writeFileSync(".env", text, { mode: 0o600 })
  console.log(`Wrote a new random ${name} into .env. Keep it for each deploy.`)
}
