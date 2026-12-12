/**
 * Score one answer of a run: grade.py, then the judge panel for the claims.
 * `record.py` runs it on the host for each claims task.
 *
 *   node src/judge-cli.ts --task DIR --answer FILE --out FILE --cap-usd 0.8
 *
 * Exit codes: 0 done, 1 an error, 2 bad setup, 4 a Claude answer that did
 * not use the Anthropic key of the account (BYOK).
 */
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseArgs } from "node:util"

import { goldSchema, scoreAnswer } from "./judge.ts"
import { NotByokError, openRouterJudge } from "./openrouter.ts"
import { loadTwin, SetupError } from "./twin.ts"

async function main() {
  const { values } = parseArgs({
    options: {
      task: { type: "string" },
      answer: { type: "string" },
      out: { type: "string" },
      "cap-usd": { type: "string" },
    },
  })
  const { out } = values
  if (!values.task || !values.answer || !out || !values["cap-usd"])
    throw new SetupError(
      "The judge needs --task, --answer, --out and --cap-usd.",
    )
  const toml = await readFile(join(values.task, "task.toml"), "utf8")
  const twinName = /^twin = "([^"]+)"$/m.exec(toml)?.[1]
  if (!twinName)
    throw new SetupError(`The task.toml of ${values.task} names no twin.`)
  const gold = goldSchema.parse(
    JSON.parse(await readFile(join(values.task, "tests", "gold.json"), "utf8")),
  )
  const answer = await readFile(values.answer, "utf8")
  const judge = openRouterJudge(process.env, Number(values["cap-usd"]))
  const write = (result: object) =>
    writeFile(out, JSON.stringify({ ...result, spentUsd: judge.spentUsd() }))
  try {
    const scored = await scoreAnswer(
      await loadTwin(twinName),
      gold,
      await readFile(join(values.task, "instruction.md"), "utf8"),
      answer,
      judge.model,
    )
    await write({
      ...scored.graded,
      claims: scored.claims,
      reward: scored.reward,
    })
  } catch (error) {
    await write({})
    throw error
  }
}

try {
  await main()
} catch (error) {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  )
  process.exitCode =
    error instanceof NotByokError ? 4 : error instanceof SetupError ? 2 : 1
}
