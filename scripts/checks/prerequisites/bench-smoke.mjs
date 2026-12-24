import { prepareSmoke } from "../evals.mjs"
import { serve } from "./shared.mjs"

// The smoke check of OrgBench: a verdict of the smoke tier for the tool
// surface of the checkout, or a host that can run the tier (evals.mjs).
await serve(import.meta.url, prepareSmoke)
