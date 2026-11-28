import { describe, expect, it } from "vitest"

import { githubRepositoryRename } from "./github-repository-rename-events.js"

const repository = (fullName: string) => {
  const [owner = "", name = ""] = fullName.split("/")
  return { id: 42, name, full_name: fullName, owner: { login: owner } }
}

describe("GitHub repository rename webhook", () => {
  it("gives the old and the new name of a rename", () => {
    expect(
      githubRepositoryRename({
        action: "renamed",
        changes: { repository: { name: { from: "Billing" } } },
        repository: repository("Acme/invoicing"),
        installation: { id: 7 },
      }),
    ).toEqual({
      installationId: 7,
      repositoryId: 42,
      from: "Acme/Billing",
      to: "Acme/invoicing",
    })
  })

  it("gives the old owner of a transfer from an organization or a user", () => {
    for (const from of [
      { organization: { login: "old-org" } },
      { user: { login: "old-org" } },
    ])
      expect(
        githubRepositoryRename({
          action: "transferred",
          changes: { owner: { from } },
          repository: repository("new-org/billing"),
          installation: { id: 7 },
        }),
      ).toEqual({
        installationId: 7,
        repositoryId: 42,
        from: "old-org/billing",
        to: "new-org/billing",
      })
  })

  it("ignores other actions, a change of case only, and a payload without the old name", () => {
    const base = {
      repository: repository("acme/billing"),
      installation: { id: 7 },
    }
    expect(
      githubRepositoryRename({ ...base, action: "created", changes: {} }),
    ).toBeNull()
    expect(
      githubRepositoryRename({
        ...base,
        action: "renamed",
        changes: { repository: { name: { from: "Billing" } } },
      }),
    ).toBeNull()
    expect(
      githubRepositoryRename({ ...base, action: "transferred", changes: {} }),
    ).toBeNull()
    expect(
      githubRepositoryRename({
        ...base,
        action: "renamed",
        changes: { repository: { name: { from: "../etc" } } },
      }),
    ).toBeNull()
  })
})
