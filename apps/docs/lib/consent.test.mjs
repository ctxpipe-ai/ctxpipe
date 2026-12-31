import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"
import vm from "node:vm"

import {
  chooseConsent,
  consentRegions,
  startConsent,
  tagScript,
} from "./consent.ts"

// These tests cover the commands that the tag gets. Google's own tag then sets the cookies.

const origin = "https://docs.ctxpipe.ai"
const saved = "; path=/; max-age=31536000; samesite=lax; secure"
const denied = ["consent", "update", { analytics_storage: "denied" }]
const granted = ["consent", "update", { analytics_storage: "granted" }]
const off = [
  "consent",
  "default",
  { ad_storage: "denied", analytics_storage: "denied" },
]

let jar
let written
let page
let requests

/** Opens a page. `trace` is the answer of Cloudflare. */
function open(trace, pageOrigin = origin) {
  requests = []
  const url = new URL(pageOrigin)
  page = {
    location: { origin: url.origin, hostname: url.hostname },
    AbortSignal,
    document: {
      get cookie() {
        return [...jar].map((pair) => pair.join("=")).join("; ")
      },
      set cookie(value) {
        written.push(value)
        const [name, content] = value.split("; ")[0].split("=")
        if (value.includes("max-age=0")) jar.delete(name)
        else jar.set(name, content)
      },
      createElement: () => ({}),
      head: { append: (tag) => requests.push(tag.src) },
    },
    fetch: async (path) => {
      requests.push(path)
      if (trace instanceof Error) throw trace
      return trace
    },
  }
  page.window = page
  vm.runInNewContext(tagScript(origin), page)
  for (const name of ["window", "document", "location"])
    globalThis[name] = page[name]
}
const from = (country) =>
  new Response(`h=docs.ctxpipe.ai\nloc=${country}\ntls=TLSv1.3\n`)

/** The commands that the tag got, as plain values of this realm. */
const commands = () =>
  Array.from(page.dataLayer, (command) =>
    JSON.parse(JSON.stringify([...command])),
  )
const assertCommands = (...consent) => {
  const all = commands()
  assert.deepEqual(all.slice(0, consent.length), consent)
  assert.deepEqual(
    all.slice(consent.length).map(([name]) => name),
    ["js", "config"],
  )
}

beforeEach(() => {
  jar = new Map([["theme", "x"]])
  written = []
})

test("the banner is for the EU, the EEA, the United Kingdom and Switzerland only", () => {
  assert.equal(new Set(consentRegions).size, 27 + 7 + 3 + 2)
  for (const country of ["DE", "FR", "IE", "NO", "IS", "LI", "GB", "CH"])
    assert.ok(consentRegions.includes(country), country)
  for (const country of ["AU", "US", "NZ"])
    assert.ok(!consentRegions.includes(country), country)
})

test("a stored choice comes before the start of the tag, and asks for no country", async () => {
  for (const [choice, update] of [
    ["granted", granted],
    ["denied", denied],
  ]) {
    jar.set("ctxpipe_consent", choice)
    open(from("DE"))
    assertCommands(off, update)
    assert.equal(await startConsent(), "closed")
    assert.ok(!requests.includes("/cdn-cgi/trace"))
  }
})

test("a visitor from the regions gets the banner, and nothing is stored", async () => {
  jar.set("_ga", "1").set("_ga_7L6J2CV5QX", "1")
  open(from("DE"))
  assert.deepEqual(commands(), [off])
  assert.equal(await page.analyticsAsk, true)
  assertCommands(off)
  assert.equal(await startConsent(), "open")
  assert.deepEqual([...jar.keys()], ["theme"])
  assert.ok(written.includes("_ga=; max-age=0; path=/; domain=ctxpipe.ai"))
})

test("a visitor without a known country gets the banner", async () => {
  for (const trace of [
    new Response("", { status: 404 }),
    from("XX"),
    from("T1"),
    new Error("offline"),
  ]) {
    open(trace)
    assert.equal(await startConsent(), "open")
    assert.deepEqual(commands()[0], off)
    assert.ok(!JSON.stringify(commands()).includes("granted"))
    assert.equal(jar.has("ctxpipe_consent"), false)
  }
})

test("a visitor from elsewhere gets only the analytics storage, and no banner", async () => {
  open(from("AU"))
  assert.equal(await startConsent(), "none")
  assertCommands(off, granted)
  assert.deepEqual(written, [])
})

test("the choice goes to the tag, and into one cookie for all of ctxpipe.ai", async () => {
  open(from("DE"))
  await startConsent()
  chooseConsent("granted")
  assert.deepEqual(commands().at(-1), granted)
  assert.equal(
    written.at(-1),
    `ctxpipe_consent=granted${saved}; domain=.ctxpipe.ai`,
  )
  jar.set("_ga", "1")
  chooseConsent("denied")
  assert.deepEqual(commands().at(-1), denied)
  assert.deepEqual(Object.fromEntries(jar), {
    theme: "x",
    ctxpipe_consent: "denied",
  })
})

test("a different host sends nothing and has no banner, and its cookie is for that host only", async () => {
  for (const host of ["http://localhost:3003", "https://notctxpipe.ai"]) {
    open(from("DE"), host)
    assert.deepEqual(requests, [])
    assert.equal(page.dataLayer, undefined)
    assert.equal(await startConsent(), "none")
    chooseConsent("granted")
    assert.equal(written.at(-1), `ctxpipe_consent=granted${saved}`)
  }
})
