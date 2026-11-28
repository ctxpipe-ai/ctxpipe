import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { config } from "dotenv"

const backendRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
// A process that Bun starts with `--no-env-file` gets each value from its
// caller, for example the backend of a checkout on the OrgBench stack
// (evals/bench/stack.sh): it reads no .env file of the checkout either.
if (!process.execArgv.includes("--no-env-file")) {
  config({ path: resolve(backendRoot, ".env.local") })
  config({ path: resolve(backendRoot, ".env") })
}
