import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"

import { z } from "zod"

/** An OAuth flow must end within this time after its start. */
export const OAUTH_FLOW_MAX_AGE_MS = 10 * 60 * 1000

const sign = (encodedPayload: string, secret: string) =>
  createHmac("sha256", secret).update(encodedPayload).digest("base64url")

/**
 * The signed `state` of the OAuth flow of one connector. A person can read
 * the state, so it must hold no secret. The payload names its provider, and
 * the read refuses a state of another provider: all providers sign with the
 * same key.
 */
export function signedOAuthState<S extends z.ZodType<object>>(
  provider: string,
  schema: S,
  options?: {
    /** Read a state with no provider name too. Its schema must be unique. */
    allowUnnamed: true
  },
) {
  return {
    sign(payload: z.infer<S>, authSecret: string): string {
      const encoded = Buffer.from(
        JSON.stringify({ ...payload, provider }),
      ).toString("base64url")
      return `${encoded}.${sign(encoded, authSecret)}`
    },
    /** The payload, or undefined when the state is not from this provider. */
    read(state: string, authSecret: string): z.infer<S> | undefined {
      const [encoded, signature, extra] = state.split(".")
      if (!encoded || !signature || extra) return undefined
      const expected = Buffer.from(sign(encoded, authSecret))
      const actual = Buffer.from(signature)
      if (
        expected.length !== actual.length ||
        !timingSafeEqual(expected, actual)
      )
        return undefined
      try {
        const payload = JSON.parse(
          Buffer.from(encoded, "base64url").toString("utf8"),
        ) as { provider?: unknown }
        const unnamed =
          options?.allowUnnamed === true && payload.provider === undefined
        if (payload.provider !== provider && !unnamed) return undefined
        return schema.parse(payload)
      } catch {
        return undefined
      }
    },
  }
}

const connectorStateSchema = z.object({
  exp: z.number().int().positive(),
  nonce: z.string().min(1),
  orgId: z.string().min(1),
  orgSlug: z.string().min(1),
  userId: z.string().min(1),
  connectionId: z.string().min(1).optional(),
})

/**
 * The state that a connector uses when it needs no fields of its own. It
 * binds the flow to one person, one organization and, for a reconnect, one
 * connection. The callback must compare `userId` with the signed-in user.
 */
export function connectorOAuthState(provider: string) {
  const state = signedOAuthState(provider, connectorStateSchema)
  return {
    create(input: {
      authSecret: string
      orgId: string
      orgSlug: string
      userId: string
      connectionId?: string
      now?: number
    }): { state: string; nonce: string } {
      const nonce = randomBytes(16).toString("base64url")
      const { authSecret, now, ...binding } = input
      return {
        nonce,
        state: state.sign(
          {
            ...binding,
            nonce,
            exp: (now ?? Date.now()) + OAUTH_FLOW_MAX_AGE_MS,
          },
          authSecret,
        ),
      }
    },
    verify(input: { authSecret: string; state: string; now?: number }) {
      const payload = state.read(input.state, input.authSecret)
      return payload && payload.exp > (input.now ?? Date.now())
        ? payload
        : undefined
    },
  }
}
