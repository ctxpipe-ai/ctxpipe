import { getSystemDb } from "../db/client.js"
import { oauthConsents } from "../db/schema/auth.js"
import { generateObjectId } from "../lib/id.js"

/**
 * The consent of a connection, as the consent page stores it. A token that a
 * test inserts itself needs one: sign-in refuses a token with no consent.
 * It is an hour old, so a consent that the test gives later is the newest.
 * Gives the consent id.
 */
export async function addOAuthConsent(connection: {
  userId: string
  clientId: string
  referenceId: string | null
}): Promise<string> {
  const id = generateObjectId("oacs")
  const givenAt = new Date(Date.now() - 60 * 60 * 1000)
  await getSystemDb()
    .insert(oauthConsents)
    .values({
      id,
      ...connection,
      scopes: ["openid"],
      createdAt: givenAt,
      updatedAt: givenAt,
    })
  return id
}
