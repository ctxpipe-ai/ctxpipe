// The entry of the in-repo capture hook (`.agents/hooks/memory-capture.sh`).
// It imports only the capture code and node builtins. Thus a checkout with a
// stale node_modules still captures: the full CLI needs third-party packages.
// `program.ts` defines the same options for `memory capture observe`;
// `runMemoryCaptureObserve` applies their defaults.
import { parseArgs } from "node:util"

import { runMemoryCaptureObserve } from "./run-capture.js"

const { values } = parseArgs({
  options: { host: { type: "string" }, event: { type: "string" } },
  allowPositionals: true,
  strict: false,
})

await runMemoryCaptureObserve({
  host: typeof values.host === "string" ? values.host : "",
  event: typeof values.event === "string" ? values.event : "",
})
