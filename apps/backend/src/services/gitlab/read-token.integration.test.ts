import { eq } from "drizzle-orm"
import { HttpResponse, http } from "msw"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { useMswServer } from "../../../test/msw.js"
import { parseEnv } from "../../config/env.js"
import { initDb, withOrgDbContext } from "../../db/client.js"
import { workspaces } from "../../db/schema/workspaces.js"
import { plainGitPins } from "../../domain/workspace-sources/plain-git-pin.js"
import { runVaultName } from "../../domain/workspaces/agent-vault.js"
import { refreshIngestSandboxEgress } from "../../domain/workspaces/ingest-sandbox-egress.js"
import {
  getGitlabConnectionConfig,
  saveGitlabConnection,
} from "../../models/gitlab-connector.js"
import { sandboxGitTokenStore } from "../../models/sandbox-git-tokens.js"
import { replaceWorkspaceSourceRows } from "../../models/workspace-sources.js"
import { agentVaultServices } from "../../test/agent-vault-services.js"
import { githubCoverage } from "../../test/github-coverage.js"
import { seedSourcesOrg } from "../../test/workspace-sources-fixture.js"
import { plainGitReadCredential } from "../git/plain-git-credential.js"
import {
  checkedPlainGitRemote,
  plainGitRemote,
  usePlainGitNetwork,
} from "../git/plain-git-remote.js"

/*
 * One organization never reads with the GitLab token of another one
 * (ADR-085): two organizations with a connection each, and one with none, on
 * a real Postgres with row-level security.
 */

/** The projects that GitLab lets each token read. */
const readable: Record<string, string[]> = {
  "glpat-alpha": ["acme/web", "shared/lib"],
  "glpat-alpha-two": ["acme/tools/cli"],
  "glpat-beta": ["globex/api", "shared/lib"],
}
/** Each token that GitLab received. */
const received: string[] = []
const vaultAddress = "http://agent-vault-gitlab.test"
const vault = agentVaultServices(vaultAddress)
const github = githubCoverage()
useMswServer(
  ...github.handlers,
  ...vault.handlers,
  http.get(
    "https://gitlab.com/api/v4/projects/:path/repository/branches",
    ({ request, params }) => {
      const token = (request.headers.get("authorization") ?? "").replace(
        "Bearer ",
        "",
      )
      received.push(token)
      if (token === "glpat-outage")
        return HttpResponse.json({ message: "502" }, { status: 502 })
      if (!readable[token])
        return HttpResponse.json({ message: "401" }, { status: 401 })
      return readable[token].includes(String(params.path))
        ? HttpResponse.json([{ name: "main" }])
        : HttpResponse.json({ message: "404" }, { status: 404 })
    },
  ),
)

type Org = Awaited<ReturnType<typeof seedSourcesOrg>>
let alpha: Org
let beta: Org
let none: Org
let revoked: Org
let outage: Org
let restoreNetwork: () => void

const connect = (org: Org, accessToken: string) =>
  saveGitlabConnection({
    orgId: org.orgId,
    env: parseEnv(process.env),
    accessToken,
    tokenName: "ctxpipe",
    tokenExpiresAt: null,
  })

/** The merged source files of a Workspace of the organization. */
async function selectRepositories(
  org: Org,
  projects: string[],
  covered = true,
  commit?: string,
) {
  const workspaceId = await org.addWorkspace(`gl-${crypto.randomUUID()}`)
  if (covered) await org.coverWorkspaceRepository(workspaceId)
  await replaceWorkspaceSourceRows({
    orgId: org.orgId,
    workspaceId,
    revision: "a".repeat(40),
    rows: projects.map((project) => ({
      sourceKey: `sources/git/gitlab.com/${project.replaceAll("/", "-")}.md`,
      provider: "git",
      connectionId: null,
      scope: {
        url: `https://gitlab.com/${project}`,
        ...(commit ? { commit } : {}),
      },
      status: "ok",
      statusDetail: null,
    })),
  })
  return workspaceId
}

beforeAll(async () => {
  restoreNetwork = usePlainGitNetwork({
    lookup: async () => [{ address: "172.65.251.78" }],
  })
  alpha = await seedSourcesOrg("gitlab_alpha")
  beta = await seedSourcesOrg("gitlab_beta")
  none = await seedSourcesOrg("gitlab_none")
  revoked = await seedSourcesOrg("gitlab_revoked")
  outage = await seedSourcesOrg("gitlab_outage")
  for (const org of [alpha, beta, none, revoked, outage])
    await selectRepositories(org, [
      "shared/lib",
      "globex/api",
      "acme/web",
      "acme/tools/cli",
    ])
  await connect(alpha, "glpat-alpha")
  await connect(alpha, "glpat-alpha-two")
  await connect(beta, "glpat-beta")
})
beforeEach(() => {
  received.length = 0
})
afterAll(async () => {
  restoreNetwork?.()
  for (const org of [alpha, beta, none, revoked, outage]) {
    // A cleanup closes the pool, so open it again for the next one.
    initDb(process.env.DATABASE_URL ?? "")
    await org?.cleanup()
  }
})

const gitlabReadToken = async (
  input: Parameters<typeof plainGitReadCredential>[0],
) => (await plainGitReadCredential(input))?.token

describe("plainGitReadCredential for gitlab.com", () => {
  it("gives each organization only its own token for the same repository", async () => {
    const url = "https://gitlab.com/shared/lib.git"
    expect(await gitlabReadToken({ orgId: alpha.orgId, url })).toBe(
      "glpat-alpha",
    )
    expect(received).toEqual(["glpat-alpha"])
    received.length = 0
    expect(await gitlabReadToken({ orgId: beta.orgId, url })).toBe("glpat-beta")
    expect(received).toEqual(["glpat-beta"])
  })

  it("gives no token for a private repository of another organization, or without a connection", async () => {
    const url = "https://gitlab.com/globex/api.git"
    expect(await gitlabReadToken({ orgId: alpha.orgId, url })).toBeUndefined()
    // GitLab never got the token that could read it.
    expect(received).toEqual(["glpat-alpha", "glpat-alpha-two"])
    received.length = 0
    expect(await gitlabReadToken({ orgId: none.orgId, url })).toBeUndefined()
    expect(received).toEqual([])
  })

  it("sends no token for a repository that no merged source file names", async () => {
    readable["glpat-alpha"]?.push("acme/secret")
    expect(
      await gitlabReadToken({
        orgId: alpha.orgId,
        url: "https://gitlab.com/acme/secret.git",
      }),
    ).toBeUndefined()
    expect(received).toEqual([])
  })

  it("sends no token for a project that only a Workspace of a member's own public repository names", async () => {
    readable["glpat-alpha"]?.push("acme/payroll")
    const url = "https://gitlab.com/acme/payroll.git"
    const workspaceId = await selectRepositories(alpha, ["acme/payroll"], false)
    expect(await gitlabReadToken({ orgId: alpha.orgId, url })).toBeUndefined()
    // The API stores the connection id that the member sends, with no check.
    const connectionId = await alpha.addConnection("github")
    await withOrgDbContext(alpha.orgId, (db) =>
      db
        .update(workspaces)
        .set({ githubConnectionId: connectionId })
        .where(eq(workspaces.id, workspaceId)),
    )
    expect(await gitlabReadToken({ orgId: alpha.orgId, url })).toBeUndefined()
    expect(received).toEqual([])
    // GitHub confirms that the App of the org covers the repository.
    await alpha.coverWorkspaceRepository(workspaceId)
    expect(await gitlabReadToken({ orgId: alpha.orgId, url })).toBe(
      "glpat-alpha",
    )
  })

  it("sends no token after a member links the Workspace to a covered repository, until that repository is hydrated", async () => {
    readable["glpat-alpha"]?.push("acme/salaries")
    const url = "https://gitlab.com/acme/salaries.git"
    const read = () => gitlabReadToken({ orgId: alpha.orgId, url })
    const covered = await alpha.addWorkspace("gl-covered")
    await alpha.coverWorkspaceRepository(covered)
    const workspaceId = await selectRepositories(alpha, ["acme/salaries"])
    const setWorkspace = (
      id: string,
      values: Partial<typeof workspaces.$inferInsert>,
    ) =>
      withOrgDbContext(alpha.orgId, (db) =>
        db.update(workspaces).set(values).where(eq(workspaces.id, id)),
      )
    const [target] = await withOrgDbContext(alpha.orgId, (db) =>
      db.select().from(workspaces).where(eq(workspaces.id, covered)),
    )
    const targetUrl = target?.workspaceRepositoryUrl ?? ""
    await setWorkspace(covered, { workspaceRepositoryUrl: `${targetUrl}-old` })
    // The rows and the active revision are still those of the old repository.
    await setWorkspace(workspaceId, { workspaceRepositoryUrl: targetUrl })
    expect(await read()).toBeUndefined()
    // The hydrate made its revision active, and did not write the rows yet.
    await setWorkspace(workspaceId, {
      activeProjectionUrl: targetUrl,
      activeProjectionSha: "b".repeat(40),
    })
    await expect(read()).rejects.toThrow("updating its sources")
    expect(received).toEqual([])
  })

  it("sends no token when the GitHub App lost the Workspace repository, and tries again during an outage of GitHub", async () => {
    readable["glpat-alpha"]?.push("acme/lost")
    const url = "https://gitlab.com/acme/lost.git"
    const read = () => gitlabReadToken({ orgId: alpha.orgId, url })
    const workspaceId = await selectRepositories(alpha, ["acme/lost"])
    const [workspace] = await withOrgDbContext(alpha.orgId, (db) =>
      db.select().from(workspaces).where(eq(workspaces.id, workspaceId)),
    )
    const name = (workspace?.workspaceRepositoryUrl ?? "")
      .replace("https://github.com/", "")
      .replace(/\.git$/, "")
    github.lost.add(name)
    expect(await read()).toBeUndefined()
    github.lost.delete(name)
    github.down.add(name)
    await expect(read()).rejects.toThrow("GitHub did not confirm")
    expect(received).toEqual([])
    github.down.delete(name)
    expect(await read()).toBe("glpat-alpha")
  })

  it("keeps the pin of an approved source when a member's own Workspace names the repository with no pin", async () => {
    const gitUrl = "https://gitlab.com/acme/pinned"
    const commit = "c".repeat(40)
    await selectRepositories(alpha, ["acme/pinned"], true, commit)
    await selectRepositories(alpha, ["acme/pinned"], false)
    expect((await plainGitPins({ orgId: alpha.orgId, gitUrl })).pin).toBe(
      commit,
    )
  })

  it("selects the connection whose token reads the project", async () => {
    expect(
      await gitlabReadToken({
        orgId: alpha.orgId,
        url: "https://gitlab.com/acme/tools/cli.git",
      }),
    ).toBe("glpat-alpha-two")
  })

  it.each([
    "http://gitlab.com/acme/web.git",
    "https://gitlab.com:8443/acme/web.git",
    "https://gitlab.com.example.org/acme/web.git",
    "https://git.example.org/acme/web.git",
    "https://someone@gitlab.com/acme/web.git",
    "https://:secret@gitlab.com/acme/web.git",
  ])("sends no token for %s, also when its source is approved", async (url) => {
    expect(
      await gitlabReadToken({ orgId: alpha.orgId, url, approved: true }),
    ).toBeUndefined()
    expect(received).toEqual([])
  })

  it("marks a connection revoked when GitLab refuses its token, and uses it no more", async () => {
    const id = (await connect(revoked, "glpat-expired")) ?? ""
    const read = () =>
      gitlabReadToken({
        orgId: revoked.orgId,
        url: "https://gitlab.com/acme/web.git",
      })
    expect(await read()).toBeUndefined()
    expect(await getGitlabConnectionConfig(revoked.orgId, id)).toMatchObject({
      status: "revoked",
    })
    expect(await read()).toBeUndefined()
    expect(received).toEqual(["glpat-expired"])
  })
})

it("uses the other connection while GitLab fails for the first one, and throws when none matches", async () => {
  await connect(outage, "glpat-outage")
  await connect(outage, "glpat-beta")
  const read = (project: string) =>
    gitlabReadToken({
      orgId: outage.orgId,
      url: `https://gitlab.com/${project}.git`,
    })
  expect(await read("globex/api")).toBe("glpat-beta")
  await expect(read("acme/web")).rejects.toThrow(
    "GitLab project check failed (502)",
  )
})

describe("the readers of a plain git source", () => {
  it("gives codesearch the token of the organization, and the URL with .git", async () => {
    const url = "https://gitlab.com/shared/lib"
    expect(await checkedPlainGitRemote({ orgId: beta.orgId, url })).toEqual({
      url: `${url}.git`,
      http: expect.any(Boolean),
      credential: { username: "oauth2", token: "glpat-beta" },
    })
    expect(await checkedPlainGitRemote({ orgId: none.orgId, url })).toEqual({
      url: `${url}.git`,
      http: expect.any(Boolean),
    })
  })

  it("reads a public repository with no credential when the organization has no connection, or only a revoked one", async () => {
    const id = (await connect(revoked, "glpat-expired-too")) ?? ""
    for (const org of [none, revoked])
      for (const url of [
        "https://gitlab.com/shared/lib",
        "https://git.example.org/team/tools",
      ]) {
        const remote = await plainGitRemote({ orgId: org.orgId, url })
        expect(remote.url).toBe(
          url.startsWith("https://gitlab.com/") ? `${url}.git` : url,
        )
        expect(JSON.stringify(remote.env)).not.toMatch(
          /CTXPIPE_GIT_TOKEN|glpat/,
        )
      }
    expect(await getGitlabConnectionConfig(revoked.orgId, id)).toMatchObject({
      status: "revoked",
    })
  })

  it("puts the token in the vault of the shard only while the shard fetches its source, and records no run token", async () => {
    const refresh = async (
      org: Org,
      fetchSource: boolean,
      sourceUrl = "https://gitlab.com/shared/lib.git",
    ) => {
      const runKey = `ingest:${crypto.randomUUID()}:0`
      await refreshIngestSandboxEgress({
        orgId: org.orgId,
        runId: "run_gitlab",
        shard: 0,
        runKey,
        fetchSource,
        access: { address: vaultAddress, ownerPassword: async () => "owner" },
        egress: {
          repositories: [{ kind: "git", url: sourceUrl }],
          modelProxyUrl: "https://app.example.test/acme/openai/v1",
          capability: "cap",
          bridge: { url: "https://app.example.test/bridge", token: "b" },
        },
      })
      const name = runVaultName(runKey)
      return {
        gitlabHosts: vault.writes
          .filter((write) => write.vault === name)
          .flatMap((write) => write.hosts)
          .filter((host) => host.startsWith("gitlab.com")),
        gitCredentials: (vault.credentials.get(name) ?? []).filter((value) =>
          value.startsWith("Basic "),
        ),
      }
    }
    const basic = (token: string) =>
      `Basic ${Buffer.from(`oauth2:${token}`).toString("base64")}`

    for (const [org, token] of [
      [alpha, "glpat-alpha"],
      [beta, "glpat-beta"],
    ] as const) {
      expect(await refresh(org, true)).toEqual({
        gitlabHosts: [
          "gitlab.com:443/shared/lib.git/info/refs",
          "gitlab.com:443/shared/lib.git/git-upload-pack",
        ],
        gitCredentials: [basic(token), basic(token)],
      })
      // The step of an agent: no rule for GitLab, and no token.
      received.length = 0
      expect(await refresh(org, false)).toEqual({
        gitlabHosts: [],
        gitCredentials: [],
      })
      expect(received).toEqual([])
      // The sweep of the run tokens must not send it to GitHub.
      expect(
        await sandboxGitTokenStore(org.orgId, parseEnv(process.env)).list(
          "ingest:",
        ),
      ).toEqual([])
    }
    expect((await refresh(none, true)).gitCredentials).toEqual([])
    // HTTP on the HTTPS port: Agent Vault does not check the scheme.
    expect(
      await refresh(alpha, true, "http://gitlab.com:443/shared/lib.git"),
    ).toMatchObject({ gitCredentials: [] })
  })
})
