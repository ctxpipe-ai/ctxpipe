import { createHmac } from "node:crypto"

import { expect, it } from "vitest"

import {
  readBitbucketSignature,
  verifyBitbucketSignature,
} from "./signature.js"

const body = Buffer.from('{"push":{"changes":[]}}')
const secret = "a-made-up-webhook-secret"
const sign = (key: string, content = body) =>
  `sha256=${createHmac("sha256", key).update(content).digest("hex")}`
const verify = (header: string, content = body) => {
  const signature = readBitbucketSignature(header)
  return (
    signature &&
    verifyBitbucketSignature(signature, content, [
      { path: "acme/web", secret },
      { path: "acme/api", secret: "another-webhook-secret" },
    ])
  )
}

it("gives the paths of the secret that signed the raw body", () => {
  expect(verify(sign(secret))).toEqual(["acme/web"])
  expect(verify(sign("another-webhook-secret"))).toEqual(["acme/api"])
})

it("accepts the example of the Bitbucket docs", () => {
  // https://support.atlassian.com/bitbucket-cloud/docs/manage-webhooks/
  const signature = readBitbucketSignature(
    "sha256=c48e50b1d349b665dd7bf48bd243f22d5a22758c3f86714f0774aac3cab8fc5e",
  )
  expect(
    signature &&
      verifyBitbucketSignature(
        signature,
        Buffer.from('{"hello":"world","webhook":"secret"}'),
        [{ path: "acme", secret: "It's a Secret to Everybody" }],
      ),
  ).toEqual(["acme"])
})

it("refuses a wrong secret and a changed body", () => {
  expect(verify(sign("wrong"))).toEqual([])
  expect(verify(sign(secret), Buffer.from("{}"))).toEqual([])
})

it.each(["", "sha256=", "sha1=abcd", `sha256=${"0".repeat(63)}`, "abc"])(
  "reads no signature from %j",
  (header) => {
    expect(readBitbucketSignature(header)).toBeUndefined()
  },
)
