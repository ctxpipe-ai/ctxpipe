import type { Env } from "../../config/env.js"
import {
  type GoogleDriveConnection,
  markGoogleDriveConnectionRevoked,
  refreshGoogleDriveConnectionTokens,
} from "../../models/google-drive-connector.js"
import { GoogleDriveUnauthorizedError } from "./client.js"
import {
  GoogleDriveRevokedError,
  googleDriveApp,
  refreshGoogleDriveTokens,
} from "./oauth.js"

/**
 * Calls Google with the access token of a connection. It refreshes a token
 * that ends within a minute, and one time a token that Google refuses. When
 * Google also refuses the refresh, the connection becomes revoked, and the
 * call throws {@link GoogleDriveRevokedError}.
 *
 * `connection` gets the new tokens, so that a long sync can use it again.
 */
export async function withGoogleDriveToken<T>(
  connection: GoogleDriveConnection,
  env: Env,
  call: (accessToken: string) => Promise<T>,
): Promise<T> {
  const refresh = async () => {
    const app = googleDriveApp(env)
    if (!app) throw new Error("Google Drive is not configured")
    try {
      const tokens = await refreshGoogleDriveConnectionTokens({
        connection,
        env,
        refresh: (refreshToken) => refreshGoogleDriveTokens(app, refreshToken),
      })
      connection.accessToken = tokens.accessToken
      connection.refreshToken = tokens.refreshToken ?? connection.refreshToken
      connection.accessTokenExpiresAt =
        tokens.accessTokenExpiresAt ?? connection.accessTokenExpiresAt
    } catch (error) {
      if (error instanceof GoogleDriveRevokedError)
        await markGoogleDriveConnectionRevoked(connection, env)
      throw error
    }
  }

  if (connection.status === "revoked") throw new GoogleDriveRevokedError()
  if (Date.parse(connection.accessTokenExpiresAt) - 60_000 <= Date.now())
    await refresh()
  try {
    return await call(connection.accessToken)
  } catch (error) {
    if (!(error instanceof GoogleDriveUnauthorizedError)) throw error
    await refresh()
    return await call(connection.accessToken)
  }
}
