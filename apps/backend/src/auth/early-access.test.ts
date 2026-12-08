import { generateKeyPairSync, type KeyObject, sign } from "node:crypto"

import { describe, expect, it } from "vitest"

import { earlyAccessKeys, readInviteToken } from "./early-access.js"

// Each run makes its own key pairs: no private key is in the repo.
const crm = generateKeyPairSync("ed25519")
const other = generateKeyPairSync("ed25519")

function spki(key: KeyObject): string {
  return key.export({ format: "der", type: "spki" }).toString("base64")
}

/** A token as the CRM makes it (the contract of CTX-1987). */
function token(
  claims: unknown,
  privateKey: KeyObject = crm.privateKey,
  json = JSON.stringify(claims),
): string {
  const payload = Buffer.from(json).toString("base64url")
  const signature = sign(
    null,
    Buffer.from(`v1.${payload}`, "ascii"),
    privateKey,
  )
  return `v1.${payload}.${signature.toString("base64url")}`
}

// Invite ids are UUIDs; the CRM makes version 5 ones.
const invite1 = "2f1d6c1e-5b7a-5c3e-9d4f-0a1b2c3d4e5f"
const invite2 = "7c9e6679-7425-40de-944b-e07fc1f90ae7"
const now = new Date("2026-12-08T00:00:00Z")
const inAWeek = now.getTime() / 1000 + 7 * 86_400
const keys = earlyAccessKeys({
  EARLY_ACCESS_INVITE_PUBLIC_KEYS: `${spki(other.publicKey)}, ${spki(crm.publicKey)}`,
}) as KeyObject[]

describe("earlyAccessKeys", () => {
  it("is off without the variable", () => {
    expect(earlyAccessKeys({})).toBeUndefined()
    expect(
      earlyAccessKeys({ EARLY_ACCESS_INVITE_PUBLIC_KEYS: " " }),
    ).toBeUndefined()
  })

  it("stops on a key that is not Ed25519", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 })
    expect(() =>
      earlyAccessKeys({ EARLY_ACCESS_INVITE_PUBLIC_KEYS: spki(rsa.publicKey) }),
    ).toThrow(/Ed25519/)
    expect(() =>
      earlyAccessKeys({ EARLY_ACCESS_INVITE_PUBLIC_KEYS: "bm90IGEga2V5" }),
    ).toThrow()
  })
})

describe("readInviteToken", () => {
  it("reads the invite of a token that any of the keys signed", () => {
    expect(
      readInviteToken(token({ id: invite1, exp: inAWeek }), keys, now),
    ).toEqual({ ok: true, inviteId: invite1 })
    expect(
      readInviteToken(
        token({ id: invite2, exp: inAWeek }, other.privateKey),
        keys,
        now,
      ),
    ).toEqual({ ok: true, inviteId: invite2 })
  })

  it("refuses an expired token", () => {
    expect(
      readInviteToken(
        token({ id: invite1, exp: now.getTime() / 1000 }),
        keys,
        now,
      ),
    ).toEqual({ ok: false, reason: "expired" })
  })

  it("refuses a token of another key", () => {
    const stranger = generateKeyPairSync("ed25519")
    expect(
      readInviteToken(
        token({ id: invite1, exp: inAWeek }, stranger.privateKey),
        keys,
        now,
      ),
    ).toEqual({ ok: false, reason: "invalid" })
  })

  it("refuses a changed payload or signature", () => {
    const [version, , signature] = token({ id: invite1, exp: inAWeek }).split(
      ".",
    )
    const changedPayload = Buffer.from(
      JSON.stringify({ id: invite1, exp: inAWeek + 86_400 }),
    ).toString("base64url")
    expect(
      readInviteToken(`${version}.${changedPayload}.${signature}`, keys, now),
    ).toEqual({ ok: false, reason: "invalid" })

    const valid = token({ id: invite1, exp: inAWeek })
    const last = valid.at(-2) === "A" ? "B" : "A"
    const changedSignature = `${valid.slice(0, -2)}${last}${valid.slice(-1)}`
    expect(readInviteToken(changedSignature, keys, now)).toEqual({
      ok: false,
      reason: "invalid",
    })
  })

  it.each([
    ["an empty token", ""],
    [
      "another version",
      token({ id: invite1, exp: inAWeek }).replace(/^v1/, "v2"),
    ],
    ["a fourth part", `${token({ id: invite1, exp: inAWeek })}.x`],
    ["a payload that is not base64url", "v1.a+b.c"],
    ["a signed payload without an id", token({ exp: inAWeek })],
    ["a signed payload without an expiry", token({ id: invite1 })],
    ["a signed id that is not a UUID", token({ id: "invite-1", exp: inAWeek })],
    ["a signed payload that is not JSON", token(null, crm.privateKey, "{id")],
  ])("refuses %s", (_, value) => {
    expect(readInviteToken(value, keys, now)).toEqual({
      ok: false,
      reason: "invalid",
    })
  })
})
