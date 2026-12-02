import { quiet, serve } from "./shared.mjs"

await serve(import.meta.url, () => quiet("docker", ["info"], "Start Docker."))
