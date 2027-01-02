import { describe, expect, it } from "vitest"

import {
  explorerChildPath,
  explorerPathsAt,
  explorerRewritePrefix,
  parseWorkspaceFileJobRequest,
  planWorkspaceFileJob,
} from "./git-file-jobs.js"

const tree = [
  "AGENTS.md",
  "knowledge/billing/ledger.md",
  "knowledge/billing/tax.md",
  "knowledge/auth/login.md",
]

async function blobs(map: Record<string, string>) {
  return async (path: string) => map[path] ?? null
}

describe("explorerChildPath", () => {
  it("joins a name under a directory and rejects traversal", () => {
    expect(explorerChildPath("knowledge", "notes.md")).toBe(
      "knowledge/notes.md",
    )
    expect(explorerChildPath(null, "AGENTS.md")).toBe("AGENTS.md")
    expect(explorerChildPath("knowledge", "../secret")).toBeNull()
    expect(explorerChildPath("knowledge", "nested/file.md")).toBeNull()
  })
})

describe("explorerPathsAt", () => {
  it("returns a file itself or every blob under a directory", () => {
    expect(explorerPathsAt(tree, "AGENTS.md")).toEqual(["AGENTS.md"])
    expect(explorerPathsAt(tree, "knowledge/billing")).toEqual([
      "knowledge/billing/ledger.md",
      "knowledge/billing/tax.md",
    ])
  })
})

describe("explorerRewritePrefix", () => {
  it("rewrites a file or directory prefix", () => {
    expect(explorerRewritePrefix("AGENTS.md", "AGENTS.md", "GUIDE.md")).toBe(
      "GUIDE.md",
    )
    expect(
      explorerRewritePrefix(
        "knowledge/billing/ledger.md",
        "knowledge/billing",
        "knowledge/finance",
      ),
    ).toBe("knowledge/finance/ledger.md")
  })
})

describe("planWorkspaceFileJob", () => {
  it("saves and creates files as merge writes", async () => {
    expect(
      await planWorkspaceFileJob({
        request: { op: "save", path: "AGENTS.md", content: "# updated\n" },
        rootPath: "",
        treePaths: tree,
        readBlob: await blobs({}),
      }),
    ).toEqual({
      ok: true,
      plan: {
        mergeFiles: [{ path: "AGENTS.md", content: "# updated\n" }],
        mergeDeletePaths: [],
      },
    })
    expect(
      await planWorkspaceFileJob({
        request: { op: "create", path: "notes.md", kind: "file" },
        rootPath: "",
        treePaths: tree,
        readBlob: await blobs({}),
      }),
    ).toEqual({
      ok: true,
      plan: {
        mergeFiles: [{ path: "notes.md", content: "" }],
        mergeDeletePaths: [],
      },
    })
    expect(
      await planWorkspaceFileJob({
        request: { op: "create", path: "drafts", kind: "folder" },
        rootPath: "",
        treePaths: tree,
        readBlob: await blobs({}),
      }),
    ).toEqual({
      ok: true,
      plan: {
        mergeFiles: [{ path: "drafts/.gitkeep", content: "" }],
        mergeDeletePaths: [],
      },
    })
  })

  it("rejects creating over an existing path", async () => {
    expect(
      await planWorkspaceFileJob({
        request: { op: "create", path: "AGENTS.md", kind: "file" },
        rootPath: "",
        treePaths: tree,
        readBlob: await blobs({}),
      }),
    ).toEqual({ ok: false, error: "That path already exists." })
  })

  it("rejects a write into .git", async () => {
    expect(
      await planWorkspaceFileJob({
        request: { op: "save", path: ".git/hooks/x", content: "#!/bin/sh\n" },
        rootPath: "",
        treePaths: tree,
        readBlob: await blobs({}),
      }),
    ).toEqual({ ok: false, error: "A valid file path is required" })
  })

  it("deletes a file or every blob under a folder", async () => {
    expect(
      await planWorkspaceFileJob({
        request: { op: "delete", path: "AGENTS.md" },
        rootPath: "",
        treePaths: tree,
        readBlob: await blobs({}),
      }),
    ).toEqual({
      ok: true,
      plan: { mergeFiles: [], mergeDeletePaths: ["AGENTS.md"] },
    })
    expect(
      await planWorkspaceFileJob({
        request: { op: "delete", path: "knowledge/billing" },
        rootPath: "",
        treePaths: tree,
        readBlob: await blobs({}),
      }),
    ).toEqual({
      ok: true,
      plan: {
        mergeFiles: [],
        mergeDeletePaths: [
          "knowledge/billing/ledger.md",
          "knowledge/billing/tax.md",
        ],
      },
    })
  })

  it("renames and moves by copying blobs then deleting the source", async () => {
    const readBlob = await blobs({
      "knowledge/billing/ledger.md": "ledger",
      "knowledge/billing/tax.md": "tax",
      "AGENTS.md": "agents",
    })
    expect(
      await planWorkspaceFileJob({
        request: { op: "rename", from: "AGENTS.md", to: "GUIDE.md" },
        rootPath: "",
        treePaths: tree,
        readBlob,
      }),
    ).toEqual({
      ok: true,
      plan: {
        mergeFiles: [{ path: "GUIDE.md", content: "agents" }],
        mergeDeletePaths: ["AGENTS.md"],
      },
    })
    expect(
      await planWorkspaceFileJob({
        request: {
          op: "rename",
          from: "knowledge/billing",
          to: "knowledge/finance",
        },
        rootPath: "",
        treePaths: tree,
        readBlob,
      }),
    ).toEqual({
      ok: true,
      plan: {
        mergeFiles: [
          { path: "knowledge/finance/ledger.md", content: "ledger" },
          { path: "knowledge/finance/tax.md", content: "tax" },
        ],
        mergeDeletePaths: [
          "knowledge/billing/ledger.md",
          "knowledge/billing/tax.md",
        ],
      },
    })
    expect(
      await planWorkspaceFileJob({
        request: {
          op: "move",
          from: "AGENTS.md",
          toDirectory: "knowledge",
        },
        rootPath: "",
        treePaths: tree,
        readBlob,
      }),
    ).toEqual({
      ok: true,
      plan: {
        mergeFiles: [{ path: "knowledge/AGENTS.md", content: "agents" }],
        mergeDeletePaths: ["AGENTS.md"],
      },
    })
  })

  it("rejects a move into itself and missing blobs", async () => {
    expect(
      await planWorkspaceFileJob({
        request: {
          op: "move",
          from: "knowledge/billing",
          toDirectory: "knowledge/billing/nested",
        },
        rootPath: "",
        treePaths: tree,
        readBlob: await blobs({}),
      }),
    ).toEqual({
      ok: false,
      error: "Cannot move a folder into itself.",
    })
    expect(
      await planWorkspaceFileJob({
        request: { op: "rename", from: "AGENTS.md", to: "GUIDE.md" },
        rootPath: "",
        treePaths: tree,
        readBlob: await blobs({}),
      }),
    ).toEqual({
      ok: false,
      error: "Could not read this path to move it.",
    })
  })

  it("rejects traversal in every op path", async () => {
    expect(
      await planWorkspaceFileJob({
        request: { op: "save", path: "../secret", content: "x" },
        rootPath: "",
        treePaths: tree,
        readBlob: await blobs({}),
      }),
    ).toEqual({ ok: false, error: "A valid file path is required" })
  })

  it("refuses every op that writes or deletes a host-only path", async () => {
    const hostTree = [...tree, ".ctxpipe/sources.yaml"]
    const readBlob = await blobs({
      ".ctxpipe/sources.yaml": "sources: []\n",
      "AGENTS.md": "# x\n",
    })
    const requests = [
      { op: "save", path: ".ctxpipe/sources.yaml", content: "x" },
      { op: "save", path: ".CtxPipe/new.yaml", content: "x" },
      { op: "create", path: ".ctxpipe/extra", kind: "folder" },
      { op: "delete", path: ".ctxpipe" },
      { op: "rename", from: "AGENTS.md", to: ".ctxpipe/AGENTS.md" },
      { op: "move", from: ".ctxpipe/sources.yaml", toDirectory: "knowledge" },
    ] as const
    for (const request of requests) {
      const result = await planWorkspaceFileJob({
        request,
        rootPath: "",
        treePaths: hostTree,
        readBlob,
      })
      expect(result).toMatchObject({
        ok: false,
        error: expect.stringContaining("is host-only"),
      })
    }
  })

  it.each([
    ["", "docs/.ctxpipe", "sources.yaml"],
    ["", "docs/.CtxPipe", "sources.yaml"],
    ["", "docs/sources", "github/web.md"],
    ["", "docs/SOURCES", "GitHub/web.md"],
    ["docs/sources", "github", "web.md"],
  ])(
    "with the root folder %j refuses every op in the nested folder %s",
    async (rootPath, folder, name) => {
      const path = `${folder}/${name}`
      const readBlob = await blobs({ [path]: "x\n", "AGENTS.md": "# x\n" })
      for (const request of [
        { op: "save", path, content: "x" },
        { op: "create", path: `${folder}/github/new.md`, kind: "file" },
        { op: "delete", path },
        { op: "delete", path: folder },
        { op: "rename", from: "AGENTS.md", to: `${folder}/github/new.md` },
        { op: "rename", from: folder, to: "guides" },
        { op: "move", from: path, toDirectory: "knowledge" },
      ] as const) {
        const result = await planWorkspaceFileJob({
          request,
          rootPath,
          treePaths: [...tree, path],
          readBlob,
        })
        expect(result).toMatchObject({
          ok: false,
          error: expect.stringContaining("is host-only"),
        })
      }
    },
  )

  it.each([
    "docs/sources/papers/github.md",
    // A file with the name of a provider is no provider folder.
    "docs/sources/github",
  ])(
    "writes %s in a nested sources folder that has no provider folder",
    async (path) => {
      for (const request of [
        { op: "save", path, content: "x" },
        { op: "delete", path },
        { op: "move", from: path, toDirectory: "docs" },
      ] as const)
        expect(
          await planWorkspaceFileJob({
            request,
            rootPath: "",
            treePaths: [...tree, path],
            readBlob: await blobs({ [path]: "x\n" }),
          }),
        ).toMatchObject({ ok: true })
    },
  )
})

describe("planWorkspaceFileJob with a provider folder in a nested sources folder", () => {
  it.each([
    { op: "save", path: "docs/sources/github/x.md", content: "x" },
    { op: "move", from: "drafts/github", toDirectory: "docs/sources" },
    { op: "rename", from: "drafts", to: "docs/sources" },
  ] as const)("refuses $op", async (request) => {
    expect(
      await planWorkspaceFileJob({
        request,
        rootPath: "",
        treePaths: [...tree, "drafts/github/x.md"],
        readBlob: await blobs({ "drafts/github/x.md": "x\n" }),
      }),
    ).toEqual({
      ok: false,
      error:
        "docs/sources/github/x.md is host-only. Change it through a pull request.",
    })
  })
})

describe("parseWorkspaceFileJobRequest", () => {
  it("requires the fields for each op", () => {
    expect(
      parseWorkspaceFileJobRequest({
        op: "save",
        path: "AGENTS.md",
        content: "# x\n",
      }),
    ).toEqual({ op: "save", path: "AGENTS.md", content: "# x\n" })
    expect(
      parseWorkspaceFileJobRequest({ op: "save", path: "AGENTS.md" }),
    ).toBeNull()
    expect(
      parseWorkspaceFileJobRequest({
        op: "move",
        from: "AGENTS.md",
        toDirectory: null,
      }),
    ).toEqual({ op: "move", from: "AGENTS.md", toDirectory: null })
  })
})
