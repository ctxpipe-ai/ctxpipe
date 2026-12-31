import { describe, expect, it } from "vitest"

import { formatFileUrl } from "./WriteAccessFix"

const repository = {
  workspaceRepositoryUrl: "https://github.com/acme/docs.git",
  defaultBranch: "main",
  rootPath: "",
}

describe("formatFileUrl", () => {
  it("opens the format file on the default branch", () => {
    expect(formatFileUrl(repository)).toBe(
      "https://github.com/acme/docs/blob/main/.ctxpipe/workspace.yaml",
    )
  })

  it("keeps the slashes of the branch and the root folder, and encodes the rest", () => {
    expect(
      formatFileUrl({
        ...repository,
        defaultBranch: "release/4 beta",
        rootPath: "docs/our context",
      }),
    ).toBe(
      "https://github.com/acme/docs/blob/release/4%20beta/docs/our%20context/.ctxpipe/workspace.yaml",
    )
  })

  it("follows HEAD when the default branch is not known", () => {
    expect(formatFileUrl({ ...repository, defaultBranch: null })).toBe(
      "https://github.com/acme/docs/blob/HEAD/.ctxpipe/workspace.yaml",
    )
  })

  it("has no page for a repository that is not on GitHub", () => {
    expect(
      formatFileUrl({
        ...repository,
        workspaceRepositoryUrl: "https://gitlab.com/acme/docs.git",
      }),
    ).toBeNull()
  })
})
