import type { Env } from "../../config/env.js"
import {
  type MicrosoftConnection,
  markMicrosoftConnectionRevoked,
  refreshMicrosoftConnectionTokens,
} from "../../models/microsoft-connector.js"
import {
  MicrosoftMissingAccessError,
  type MicrosoftProvider,
  MicrosoftRevokedError,
  microsoftApp,
  refreshMicrosoftTokens,
} from "./oauth.js"

/** An API of Microsoft refuses the access token. */
export class MicrosoftUnauthorizedError extends Error {
  constructor() {
    super("Microsoft refused the access token")
    this.name = "MicrosoftUnauthorizedError"
  }
}

/**
 * Calls an API of Microsoft with the access token of a connection. It
 * refreshes a token that ends within a minute, and one time a token that the
 * API refuses. When Microsoft refuses the refresh, the connection becomes
 * revoked, and the call throws {@link MicrosoftRevokedError}. When the API
 * also refuses the new token, the person has no access to what the call asks
 * for, and the {@link MicrosoftUnauthorizedError} goes to the caller.
 *
 * `connection` gets the new tokens, so that a long sync can use it again.
 */
export async function withMicrosoftToken<T>(
  provider: MicrosoftProvider,
  connection: MicrosoftConnection,
  env: Env,
  call: (accessToken: string) => Promise<T>,
): Promise<T> {
  const refresh = async () => {
    const app = microsoftApp(env)
    if (!app) throw new Error(`${provider.label} is not configured`)
    try {
      const tokens = await refreshMicrosoftConnectionTokens({
        label: provider.label,
        connection,
        env,
        refresh: (refreshToken) =>
          refreshMicrosoftTokens({
            provider,
            app,
            tenantId: connection.tenantId,
            refreshToken,
          }),
      })
      connection.accessToken = tokens.accessToken
      connection.refreshToken = tokens.refreshToken ?? connection.refreshToken
      connection.accessTokenExpiresAt =
        tokens.accessTokenExpiresAt ?? connection.accessTokenExpiresAt
    } catch (error) {
      // A person must sign in again in both cases.
      if (
        !(error instanceof MicrosoftRevokedError) &&
        !(error instanceof MicrosoftMissingAccessError)
      )
        throw error
      await markMicrosoftConnectionRevoked(connection, env)
      throw new MicrosoftRevokedError()
    }
  }

  if (connection.status === "revoked") throw new MicrosoftRevokedError()
  if (Date.parse(connection.accessTokenExpiresAt) - 60_000 <= Date.now())
    await refresh()
  const { accessToken } = connection
  try {
    return await call(accessToken)
  } catch (error) {
    if (!(error instanceof MicrosoftUnauthorizedError)) throw error
    // A call at the same time can have the new token already.
    if (connection.accessToken === accessToken) await refresh()
    return await call(connection.accessToken)
  }
}
