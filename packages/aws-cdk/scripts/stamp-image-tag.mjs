#!/usr/bin/env node

import { execFileSync } from "node:child_process"
import { readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

// The build output, not the source: tests and checks read the source, which
// keeps a fixed tag. Run this script after tsc.
const targetFile = resolve(
  fileURLToPath(new URL("../lib/pinned-service-image-tag.js", import.meta.url)),
)

function resolveMainShaFallback() {
  for (const ref of ["origin/main", "main"]) {
    try {
      const sha = execFileSync("git", ["rev-parse", "--verify", ref], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim()
      if (/^[A-Fa-f0-9]{40}$/.test(sha)) {
        return sha
      }
    } catch {
      // Ignore missing refs and continue fallback chain.
    }
  }

  return "latest"
}

const imageTag =
  process.env.IMAGE_TAG || process.env.GITHUB_SHA || resolveMainShaFallback()

if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(imageTag)) {
  throw new Error(`Invalid image tag: ${imageTag}`)
}

const pattern = /(PINNED_SERVICE_IMAGE_TAG = )"([^"]+)"/
const file = await readFile(targetFile, "utf8")
const currentTag = file.match(pattern)?.[2]
if (!currentTag) {
  throw new Error(
    `${targetFile} has no PINNED_SERVICE_IMAGE_TAG. Run tsc before this script.`,
  )
}
await writeFile(targetFile, file.replace(pattern, `$1"${imageTag}"`))
console.log(`Set PINNED_SERVICE_IMAGE_TAG from ${currentTag} to ${imageTag}`)
