import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { hostname } from "node:os"
import { dirname, join } from "node:path"

import { pull, quiet, root, serve } from "./shared.mjs"

// Screenshots are taken in one pinned image (scripts/ci/visual-capture.mjs).
// The Docker server must run linux/arm64 itself: an emulated browser gives
// other pixels, and a slow, flaky run.
await serve(import.meta.url, () => {
  const visualPin = JSON.parse(
    readFileSync(join(root, "scripts/ci/visual-container.json"), "utf8"),
  )
  const platform = quiet(
    "docker",
    ["version", "--format", "{{.Server.Os}}/{{.Server.Arch}}"],
    "Start Docker.",
  )
  if (platform !== visualPin.platform)
    throw new Error(
      `The Docker server is ${platform}; screenshots need ${visualPin.platform}. Use an arm64 host or an arm64 VM (colima start --arch aarch64 --memory 4).`,
    )
  const image = `${visualPin.image}:${visualPin.tag}@${visualPin.digest}`
  try {
    quiet("docker", ["image", "inspect", image], "")
  } catch {
    pull(["--platform", visualPin.platform, image], `Run: docker pull ${image}`)
  }
  // The tag of the pin follows the lockfile (check-visual-container.mjs), but
  // the digest can stay behind. The image must hold the browsers that the
  // installed Playwright launches.
  const playwright = createRequire(
    createRequire(join(root, "apps/ui/package.json")).resolve(
      "playwright/package.json",
    ),
  ).resolve("playwright-core/package.json")
  const { browsers } = JSON.parse(
    readFileSync(join(dirname(playwright), "browsers.json"), "utf8"),
  )
  // The label of a test container (scripts/ci/test-containers.mjs, which
  // this file does not import: it would become a check definition). The
  // `finally` removes the container also after a time-out of the client. A
  // signal waits for the end of the synchronous docker call, so that the
  // `finally` runs; then the signal ends the process as before.
  const probe = `ctxpipe-test-visual-probe-${process.pid}`
  const signals = []
  const held = (signal) => signals.push(signal)
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, held)
  let present
  try {
    present = quiet(
      "docker",
      [
        "run",
        "--rm",
        "--name",
        probe,
        "--label",
        `ai.ctxpipe.test=${process.env.CTXPIPE_TEST_OWNER || `${hostname()}/${process.pid}`}`,
        "--platform",
        visualPin.platform,
        "--entrypoint",
        "ls",
        image,
        "/ms-playwright",
      ],
      `Run: docker pull ${image}`,
    ).split("\n")
  } finally {
    spawnSync("docker", ["rm", "--force", "--volumes", probe], {
      stdio: "ignore",
    })
    // Node runs a signal listener only after the synchronous call.
    setImmediate(() => {
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
        process.off(signal, held)
      if (signals[0]) process.kill(process.pid, signals[0])
    })
  }
  const missing = browsers
    .filter(({ name }) => name.startsWith("chromium"))
    .map(({ name, revision }) => `${name.replaceAll("-", "_")}-${revision}`)
    .filter((directory) => !present.includes(directory))
  if (missing.length)
    throw new Error(
      `${image} has no ${missing.join(", ")} (its browsers: ${present.join(", ")}). The digest does not match the playwright version of the lockfile. Pin the linux/arm64 digest of ${visualPin.image}:${visualPin.tag} in scripts/ci/visual-container.json.`,
    )
})
