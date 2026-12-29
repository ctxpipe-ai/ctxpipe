import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:https"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import type { Db } from "../../db/client.js"
import {
  bareRepository,
  git,
  startGitHttpServer,
} from "../../test/gitHttpServer.js"
import { phaseCloneCheckout } from "./phases.js"

/*
 * A private GitLab repository (ADR-085): a real Git remote over HTTPS that
 * answers 401 until it gets the access token of the request.
 */
const TOKEN = "glpat-fixture-4f2a9c"
const AUTHORIZATION = `Basic ${Buffer.from(`oauth2:${TOKEN}`).toString("base64")}`
let root: string
let plain: Awaited<ReturnType<typeof startGitHttpServer>>
let secure: ReturnType<typeof createServer>
let origin: string
let sha: string

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "codesearch-gitlab-token-"))
  sha = await bareRepository(join(root, "repos"), "acme/web.git", {
    "a.txt": "private\n",
  })
  plain = await startGitHttpServer(join(root, "repos"))
  const [key, cert] = [join(root, "key.pem"), join(root, "cert.pem")]
  execFileSync(
    "openssl",
    [
      ..."req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=localhost".split(
        " ",
      ),
      ...["-addext", "subjectAltName=DNS:localhost"],
      ...["-keyout", key, "-out", cert],
    ],
    { stdio: "ignore" },
  )
  secure = createServer(
    { key: await readFile(key), cert: await readFile(cert) },
    async (request, response) => {
      if (request.headers.authorization !== AUTHORIZATION) {
        response.writeHead(401, { "www-authenticate": 'Basic realm="git"' })
        response.end()
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      const { host: _host, authorization: _token, ...headers } = request.headers
      const answer = await fetch(
        `http://127.0.0.1:${plain.port}${request.url}`,
        {
          method: request.method,
          headers: headers as Record<string, string>,
          ...(request.method === "POST" ? { body: Buffer.concat(chunks) } : {}),
        },
      )
      response.writeHead(answer.status, {
        "content-type": answer.headers.get("content-type") ?? "",
      })
      response.end(Buffer.from(await answer.arrayBuffer()))
    },
  )
  await new Promise<void>((resolve) => secure.listen(0, "localhost", resolve))
  origin = `https://localhost:${(secure.address() as AddressInfo).port}`
  vi.stubEnv("GIT_SSL_CAINFO", cert)
})

afterAll(async () => {
  vi.unstubAllEnvs()
  secure?.close()
  await plain?.stop()
  await rm(root, { recursive: true, force: true })
})

function clone(name: string, token?: string, url = `${origin}/acme/web.git`) {
  const clonePath = join(root, name)
  return phaseCloneCheckout(
    {
      // Step writes are best-effort; an unusable database only drops them.
      db: {} as Db,
      orgId: "org_test",
      repoId: "repo_test",
      repoGitUrl: url,
      plainGit: {
        url,
        http: true,
        ...(token ? { credential: { username: "oauth2", token } } : {}),
      },
      checkoutKey: "main",
      clonePath,
      sharedClonePath: `${clonePath}-shared.git`,
      scipIndexPath: join(root, "scip"),
      zoektRepoId: 1,
      zoektName: "gitlab.com/acme/web",
      repoName: "acme/web",
      repoUrl: url,
    },
    {},
  )
}

describe("phaseCloneCheckout of a private GitLab repository", () => {
  it("clones with the access token, and keeps it out of the git config", async () => {
    expect((await clone("private", TOKEN)).targetHash).toBe(sha)
    expect(await readFile(join(root, "private", "a.txt"), "utf8")).toBe(
      "private\n",
    )
    const config = join(root, "private-shared.git", "config")
    expect(await readFile(config, "utf8")).not.toContain(TOKEN)
    expect(
      await git(["config", "--file", config, "--get", "remote.origin.url"]),
    ).toBe(`${origin}/acme/web.git`)
  })

  it("refuses the clone with no token, and with a wrong one that no error shows", async () => {
    await expect(clone("anonymous")).rejects.toThrow()
    const error = await clone("wrong", `${TOKEN}-wrong`).catch(
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(Error)
    expect(
      `${(error as Error).message}${(error as Error).stack}`,
    ).not.toContain(TOKEN)
  })

  it("does not send the token over plain HTTP", async () => {
    await expect(
      clone("downgrade", TOKEN, `http://127.0.0.1:${plain.port}/acme/web.git`),
    ).rejects.toThrow("only to an https:// URL")
  })
})
