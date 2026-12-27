import type { Env } from "../../config/env.js"
import { pkceCookie, pkceVerifierFromHeader } from "../connectors/oauth/pkce.js"
import { connectorOAuthState } from "../connectors/oauth/state.js"
import { pagerdutyRedirectUri } from "./client.js"

export {
  parsePkceCookie as parsePagerdutyPkceCookie,
  serializePkceCookie as serializePagerdutyPkceCookie,
} from "../connectors/oauth/pkce.js"

export const {
  create: createPagerdutyOAuthState,
  verify: verifyPagerdutyOAuthState,
} = connectorOAuthState("pagerduty")

export const PAGERDUTY_PKCE_COOKIE = "pagerduty_pkce"

export const pagerdutyPkceCookie = (env: Env) =>
  pkceCookie(PAGERDUTY_PKCE_COOKIE, pagerdutyRedirectUri(env))

export const pagerdutyPkceCookieFromHeader = (
  cookieHeader: string | undefined,
  nonce: string,
) => pkceVerifierFromHeader(PAGERDUTY_PKCE_COOKIE, cookieHeader, nonce)
