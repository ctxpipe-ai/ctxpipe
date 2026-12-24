import { generateKeyPairSync } from "node:crypto"

import { describe, expect, it } from "vitest"

import { parseEnv } from "./env.js"

const PUBLIC_KEY = generateKeyPairSync("ed25519")
  .publicKey.export({ format: "pem", type: "spki" })
  .toString()

describe("parseEnv token keys", () => {
  it("starts with the public keys and no AUTH_SECRET", () => {
    expect(
      parseEnv({ CODESEARCH_TOKEN_PUBLIC_KEYS: PUBLIC_KEY })
        .CODESEARCH_TOKEN_PUBLIC_KEYS,
    ).toBe(PUBLIC_KEY)
  })

  it("refuses to start with neither the public keys nor AUTH_SECRET", () => {
    expect(() => parseEnv({})).toThrow(/CODESEARCH_TOKEN_PUBLIC_KEYS/)
  })

  it.each([
    ["text with no key", "not a key"],
    [
      "a key that is not Ed25519",
      generateKeyPairSync("x25519")
        .publicKey.export({ format: "pem", type: "spki" })
        .toString(),
    ],
  ])("refuses public keys that hold %s", (_case, value) => {
    expect(() => parseEnv({ CODESEARCH_TOKEN_PUBLIC_KEYS: value })).toThrow(
      /CODESEARCH_TOKEN_PUBLIC_KEYS/,
    )
  })
})

// The index path of a deploy (ADR-081 decision 9): the deploy sets all six
// settings of the index runs for the sandbox path, or none of them for the
// in-container path. A part of them is a deploy error, so codesearch does not
// start.
describe("parseEnv index sandbox settings", () => {
  const keys = { CODESEARCH_TOKEN_PUBLIC_KEYS: PUBLIC_KEY }
  const sandbox = {
    INDEX_SANDBOX_CLUSTER: "index-runs",
    INDEX_SANDBOX_CAPACITY_PROVIDER: "index-sandbox-0a1b2c3d",
    INDEX_SANDBOX_SUBNET: "subnet-0aa",
    INDEX_SANDBOX_SECURITY_GROUP: "sg-0bb",
    INDEX_SANDBOX_BUCKET: "ctxpipe-index-runs-000000000000",
    INDEX_SANDBOX_TASK_FAMILY: "index-sandbox-run",
  }

  it("starts with none of them: the in-container path", () => {
    expect(parseEnv(keys)).not.toHaveProperty("INDEX_SANDBOX_CLUSTER")
  })

  it("starts with all six: the sandbox path", () => {
    expect(parseEnv({ ...keys, ...sandbox })).toMatchObject(sandbox)
  })

  it.each(Object.keys(sandbox))("refuses to start without %s", (missing) => {
    expect(() =>
      parseEnv({ ...keys, ...sandbox, [missing]: undefined }),
    ).toThrow(/INDEX_SANDBOX/)
  })

  it("reads an empty value as not set", () => {
    expect(() =>
      parseEnv({ ...keys, ...sandbox, INDEX_SANDBOX_BUCKET: "" }),
    ).toThrow(/INDEX_SANDBOX/)
  })
})
