// The runner files of the merge gate (`runner` in gate.mjs mode): they run
// a check, but cannot change which checks exist or what a check expects. A
// test keeps this list equal to the files that gate.mjs names, except the
// prerequisite modules: a screenshot check keeps a change to its own
// prerequisite, so a module is no runner input.
export const runnerFiles = [
  "scripts/checks/run.mjs",
  "scripts/checks/selected.mjs",
  "scripts/checks/rerun-failed.mjs",
  "scripts/ci/prerequisites.mjs",
]

// The other inputs of a `selectAll` lane that run its checks, but cannot
// change what a check expects, by lane name.
// `visual`: the Node of `.node-version` runs the Storybook build, the
// capture harness and the compare. It does not render a screenshot: Chromium
// renders the page in the pinned container, and the Node of that image runs
// the capture script. The Storybook build does not depend on it: with Node
// 24.22.1 and with Node 26.13.1, 2,519 of the 2,520 files of
// `storybook-static` were the same byte for byte (2026-11-30). The other
// file, `project.json`, also differs between two builds with one Node. The
// change from Node 24.22.1 to 26.13.1 (PR #744) ran the full screenshot
// lane, which passed, and changed no baseline (CTX-1557).
export const laneRunnerInputs = { visual: [".node-version"] }

// The manifest with `runnerInputs` on each check of a `selectAll` lane: the
// inputs of the check that are runner files or that `laneRunnerInputs`
// names. A selector keeps such a check only when an input other than a
// runner input reached it (scripts/checks/README.md, Unsampled lanes).
// Another lane has no use for the field, and the factory wants one list for
// each lane name, which checks of two families can share. Only list.mjs
// imports this module, so no key holds it.
export const withRunnerInputs = (manifest) => ({
  ...manifest,
  checks: manifest.checks.map((check) => {
    const runnerInputs = check.selectAll
      ? check.inputs.filter(
          (input) =>
            runnerFiles.includes(input) ||
            laneRunnerInputs[check.lane]?.includes(input),
        )
      : []
    return runnerInputs.length ? { ...check, runnerInputs } : check
  }),
})
