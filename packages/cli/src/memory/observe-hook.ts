// The entry of the in-repo capture hook (`.agents/hooks/memory-capture.sh`).
// It imports only the capture code and node builtins. Thus a checkout with a
// stale node_modules still captures: the full CLI needs third-party packages.
import { parseArgs } from "node:util"

import { runMemoryCaptureObserve } from "./run-capture.js"

const { values } = parseArgs({
  options: {
    host: { type: "string", default: "" },
    event: { type: "string", default: "unknown" },
  },
  allowPositionals: true,
  strict: false,
})

await runMemoryCaptureObserve({
  host: String(values.host),
  event: String(values.event),
})
