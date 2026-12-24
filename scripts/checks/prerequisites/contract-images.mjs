import { pins, pull, quiet, serve } from "./shared.mjs"

// Pulls a missing contract image by its pinned digest. The image is only
// inspected, never run, so a disk cleanup on a shared Docker host can
// remove it between runs; the digest makes the pull as fixed as a lockfile.
await serve(import.meta.url, () => {
  for (const pin of Object.values(pins.contracts)) {
    const image = `${pin.image}:${pin.tag}@${pin.digest}`
    const fix = `Run: docker pull ${image}`
    const pinned = () => {
      try {
        const digests = JSON.parse(
          quiet(
            "docker",
            ["image", "inspect", "--format", "{{json .RepoDigests}}", image],
            "",
          ),
        )
        return (
          Array.isArray(digests) &&
          digests.includes(`${pin.image}@${pin.digest}`)
        )
      } catch {
        return false
      }
    }
    if (pinned()) continue
    pull([image], fix)
    if (!pinned())
      throw new Error(`${image} does not have the pinned digest. ${fix}`)
  }
})
