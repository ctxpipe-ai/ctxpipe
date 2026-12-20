import { createHash, randomBytes } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"

import { AsyncEntry } from "@napi-rs/keyring"

import { isObject } from "./json.js"
import { isHttpsUrl } from "./rpc.js"

// A checkout cannot select the destination of a credential.
export function readOrigin(value: string) {
  if (isHttpsUrl(value)) {
    const url = new URL(value)
    if (
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash
    )
      return url.origin
  }
  throw new Error(
    "Give an HTTPS origin with --base-url. Only loopback hosts can use HTTP.",
  )
}

type Grant = {
  clientId: string
  accessToken: string
  refreshToken?: string
  expiresAt: number
}

async function post(
  origin: string,
  path: string,
  body: string | URLSearchParams,
) {
  const response = await fetch(origin + "/.auth/api/v1/auth/oauth2/" + path, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    headers: {
      origin,
      "content-type":
        typeof body === "string"
          ? "application/json"
          : "application/x-www-form-urlencoded",
    },
    body,
  })
  if (!response.ok)
    throw new Error(
      `OAuth ${path} failed (HTTP ${response.status}). Run ctxpipe auth login --mcp again.`,
    )
  const result: unknown = await response.json().catch(() => null)
  if (!isObject(result)) throw new Error("Invalid OAuth response.")
  return result
}

async function token(
  origin: string,
  clientId: string,
  fields: Record<string, string>,
): Promise<Grant> {
  const result = await post(
    origin,
    "token",
    new URLSearchParams({
      client_id: clientId,
      resource: origin + "/mcp",
      ...fields,
    }),
  )
  if (
    typeof result.access_token !== "string" ||
    !result.access_token ||
    typeof result.expires_in !== "number"
  )
    throw new Error("Invalid OAuth token response.")
  return {
    clientId,
    accessToken: result.access_token,
    refreshToken:
      typeof result.refresh_token === "string"
        ? result.refresh_token
        : fields.refresh_token,
    expiresAt: Date.now() + result.expires_in * 1000,
  }
}

export async function refresh(origin: string, grant: Grant) {
  if (!grant.refreshToken)
    throw new Error("The grant expired. Run ctxpipe auth login --mcp.")
  return token(origin, grant.clientId, {
    grant_type: "refresh_token",
    refresh_token: grant.refreshToken,
  })
}

export async function authorize(
  origin: string,
  show: (url: URL) => Promise<void>,
) {
  const state = randomBytes(32).toString("base64url")
  const verifier = randomBytes(32).toString("base64url")
  const server = createServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  try {
    const address = server.address()
    if (!address || typeof address === "string")
      throw new Error("No local callback port.")
    const host = "127.0.0.1:" + address.port
    const redirect = "http://" + host + "/callback"
    const registration = await post(
      origin,
      "register",
      JSON.stringify({
        client_name: "ctxpipe CLI",
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    )
    const clientId = registration.client_id
    if (typeof clientId !== "string" || !clientId)
      throw new Error("OAuth registration gave no client ID.")
    const url = new URL(origin + "/.auth/api/v1/auth/oauth2/authorize")
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirect,
      state,
      resource: origin + "/mcp",
      scope: "ctxpipe:read offline_access",
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    }).toString()
    const callback = new Promise<string>((resolve) => {
      server.on("request", (req, res) => {
        const incoming = URL.parse(req.url ?? "", redirect)
        if (
          req.method !== "GET" ||
          req.headers.host !== host ||
          incoming?.host !== host ||
          incoming.pathname !== "/callback" ||
          incoming.searchParams.get("state") !== state
        ) {
          res.writeHead(400).end()
          return
        }
        res
          .writeHead(200, {
            "content-type": "text/plain",
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
          })
          .end("Return to the terminal to check your sign-in.")
        resolve(incoming.searchParams.get("code") ?? "")
      })
    })
    const timeout = AbortSignal.timeout(180_000)
    await show(url)
    const code = await Promise.race([
      callback,
      once(timeout, "abort").then(() => ""),
    ])
    if (!code) throw new Error("Sign-in was denied or timed out.")
    return await token(origin, clientId, {
      grant_type: "authorization_code",
      code,
      redirect_uri: redirect,
      code_verifier: verifier,
    })
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

// The setup device token and this read grant have separate keychain entries.
export async function mcpLogin(baseUrl: string) {
  const origin = readOrigin(baseUrl)
  const grant = await authorize(origin, async (url) => {
    console.error(
      "Open this URL in a browser on this computer and approve read access:\n" +
        url.href,
    )
  })
  await save(new AsyncEntry("ctxpipe-mcp", origin), grant)
  console.log("Signed in for Workspace reads.")
}

async function save(entry: AsyncEntry, grant: Grant) {
  try {
    await entry.setPassword(JSON.stringify(grant))
  } catch {
    throw new Error(
      "Cannot save the grant in your keychain. Set CTXPIPE_API_KEY instead.",
    )
  }
}

export async function mcpLogout(baseUrl: string, json: boolean) {
  await new AsyncEntry("ctxpipe-mcp", readOrigin(baseUrl)).deletePassword()
  console.log(
    json
      ? JSON.stringify({ status: "ok", baseUrl })
      : "Removed the local Workspace grant.",
  )
}

export async function readToken(origin: string) {
  const entry = new AsyncEntry("ctxpipe-mcp", origin)
  const raw = await entry.getPassword().catch(() => null)
  const grant: unknown = raw ? JSON.parse(raw) : null
  if (
    !isObject(grant) ||
    typeof grant.clientId !== "string" ||
    typeof grant.accessToken !== "string" ||
    typeof grant.expiresAt !== "number"
  )
    throw new Error("Run ctxpipe auth login --mcp or set CTXPIPE_API_KEY.")
  if (grant.expiresAt > Date.now() + 60_000) return grant.accessToken
  const renewed = await refresh(origin, {
    clientId: grant.clientId,
    accessToken: grant.accessToken,
    expiresAt: grant.expiresAt,
    refreshToken:
      typeof grant.refreshToken === "string" ? grant.refreshToken : undefined,
  })
  await save(entry, renewed)
  return renewed.accessToken
}
