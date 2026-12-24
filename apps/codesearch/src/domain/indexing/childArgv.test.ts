import { join, relative } from "node:path"

import { describe, expect, it } from "vitest"

import { REPO_CACHE_DIR, ZOEKT_INDEX_DIR } from "../../config/paths.js"
import { assertBrokerArgv } from "../../utils/brokerSpawn.js"
import { childArgv } from "./childArgv.js"

/*
 * ADR-079, decision 7: each process in the container can read the argv of
 * each other process, so the argv of a child of the broker holds no org or
 * repository id.
 */

const ids = { orgId: "org_argvunit", repoId: "repo_argvunit" }
const scope = join(REPO_CACHE_DIR, ids.orgId, ids.repoId)
const checkout = join(scope, "checkouts", "default")

describe("childArgv", () => {
  it("makes each path in the folder of the repository relative to the cwd", () => {
    expect(
      childArgv(
        [
          "scip-go",
          "index",
          "--output",
          join(scope, "checkouts", "default.go.scip"),
          `--config=${join(scope, "jobs", "a1", "tmp", "pyrefly.toml")}`,
          join(checkout, "cmd", "api"),
          checkout,
          join(checkout, "-client", "tsconfig.json"),
          "./relative",
        ],
        { ...ids, cwd: checkout },
      ),
    ).toEqual([
      "scip-go",
      "index",
      "--output",
      "../default.go.scip",
      "--config=../../jobs/a1/tmp/pyrefly.toml",
      "./cmd/api",
      ".",
      "./-client/tsconfig.json",
      "./relative",
    ])
  })

  it("makes a path below another data folder relative to the cwd too", () => {
    const staging = join(ZOEKT_INDEX_DIR, ".build", "a1")
    const argv = childArgv(
      ["zoekt-index", "-index", staging, "-meta", `${staging}.meta.json`, "."],
      { ...ids, cwd: checkout },
    )
    expect(argv[2]).toBe(relative(checkout, staging))
    expect(argv[4]).toBe(relative(checkout, `${staging}.meta.json`))
    expect(() =>
      assertBrokerArgv(["checkout-sandbox", "run", "--", ...argv]),
    ).not.toThrow()
  })

  it("refuses an argv that still holds the org id or the repository id", () => {
    for (const part of [
      `/elsewhere/${ids.orgId}/x`,
      `--name=${ids.repoId}`,
      `${scope}-other/x`,
    ])
      expect(() =>
        childArgv(["indexer", part], { ...ids, cwd: checkout }),
      ).toThrow(/holds the org or repository id/)
  })
})
