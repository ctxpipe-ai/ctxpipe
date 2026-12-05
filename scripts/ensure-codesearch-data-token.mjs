// `pnpm start` runs this before Docker Compose. codesearch needs
// CODESEARCH_DATA_TOKEN, a value of the deploy that no older release knew
// (ADR-079, decision 9). When the .env of the current folder has no value
// for it, this writes a random one. It never changes a value that is there.
import { randomBytes } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { parseEnv } from "node:util"

const name = "CODESEARCH_DATA_TOKEN"
let text = ""
try {
  text = readFileSync(".env", "utf8")
} catch (error) {
  if (error.code !== "ENOENT") throw error
}
const line = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=(.*)$`, "gm")
// The last line for the name sets it. The dotenv parse of Node reads its
// quotes and comment as Compose does. It gets only that line, because it
// reads an empty value with spaces as the next line.
const assigned = [...text.matchAll(line)].at(-1)
const value = assigned && parseEnv(`V=${assigned[1].trim()}`).V
if (!value) {
  const token = `${name}=${randomBytes(16).toString("hex")}`
  text =
    value === undefined
      ? `${text}${text && !text.endsWith("\n") ? "\n" : ""}${token}\n`
      : text.replace(line, token)
  writeFileSync(".env", text, { mode: 0o600 })
  console.log(`Wrote a new random ${name} into .env. Keep it for each deploy.`)
}
