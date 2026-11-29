import { afterAll, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { commandInbox, sesLinkPrefix } from "./inbox"

/*
 * The inbox command is a real program: a shell script that answers as
 * `factory inbox wait` does (the link on stdout, exit 1 when no mail came,
 * exit 2 for a prefix with nothing after the \`/\` that ends the host).
 */

const dir = mkdtempSync(join(tmpdir(), "inbox-test-"))
const script = join(dir, "fake-inbox")
writeFileSync(
  script,
  `#!/bin/sh
# $1 = address, $2 = --link, $3 = prefix, $4 = --timeout, $5 = seconds
case "$3" in
  http*://*/?*) ;;
  *) echo "--link takes a URL with its host and a path" >&2; exit 2 ;;
esac
case "$1" in
  agent+ok@*) echo "Waiting…"; echo "$3?token=abc&for=$1" ;;
  agent+other@*) echo "https://elsewhere.example.net/x" ;;
  *) echo "no message to $1 within $5s" >&2; exit 1 ;;
esac
`,
)
chmodSync(script, 0o755)
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const prefix = sesLinkPrefix("us-west-2")

describe("the inbox command", () => {
  test("gives the address, the prefix and the timeout, and returns the link", async () => {
    const link = await commandInbox(`${script}`).waitForLink(
      "agent+ok@inbox.example.com",
      prefix,
      7,
    )

    expect(link).toBe(`${prefix}?token=abc&for=agent+ok@inbox.example.com`)
  })

  test("refuses a prefix with nothing after the host, as the inbox does", async () => {
    await expect(
      commandInbox(script).waitForLink(
        "agent+ok@inbox.example.com",
        "https://email-verification.us-west-2.amazonaws.com/",
        7,
      ),
    ).rejects.toThrow("exit 2")
  })

  test("refuses a link with another prefix, and a command that found no mail", async () => {
    const inbox = commandInbox(script)

    await expect(
      inbox.waitForLink("agent+other@inbox.example.com", prefix, 7),
    ).rejects.toThrow("No mail with a link")
    await expect(
      inbox.waitForLink("agent+none@inbox.example.com", prefix, 7),
    ).rejects.toThrow("exit 1")
  })
})
