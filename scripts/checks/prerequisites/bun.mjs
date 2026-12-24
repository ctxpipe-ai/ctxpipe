import { declared, quiet, serve } from "./shared.mjs"

// `bun check` (the Typecheck check) needs the version of `engines`. An older
// Bun runs the `check` script of a package, or finds none.
await serve(import.meta.url, () => {
  const wanted = declared("package.json", /"bun": "\^([\d.]+)"/)
  const found = quiet(
    "bun",
    ["--version"],
    `Install Bun ${wanted} or newer (package.json engines).`,
  )
  const parts = (version) => version.split(".").map(Number)
  const [have, want] = [parts(found), parts(wanted)]
  const index = have.findIndex((part, i) => part !== want[i])
  const older = index !== -1 && have[index] < want[index]
  if (older)
    throw new Error(
      `Bun ${found} is older than ${wanted}, so it has no \`bun check\`. Install Bun ${wanted} or newer (package.json engines).`,
    )
})
