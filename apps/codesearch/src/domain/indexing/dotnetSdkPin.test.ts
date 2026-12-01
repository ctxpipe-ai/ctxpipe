import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { relaxDotnetSdkPin } from "./dotnetSdkPin.js"

const temporaryDirectories: string[] = []

function checkout(globalJson?: string): string {
  const root = mkdtempSync(join(tmpdir(), "dotnet-sdk-pin-"))
  temporaryDirectories.push(root)
  if (globalJson !== undefined)
    writeFileSync(join(root, "global.json"), globalJson)
  return root
}

afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) {
    rmSync(path, { recursive: true, force: true })
  }
})

describe("relaxDotnetSdkPin", () => {
  it("lets the SDK pin roll forward to the newest SDK during the run, and puts the file back", async () => {
    const original =
      '{\n  "sdk": { "version": "10.0.100", "rollForward": "latestFeature" },\n  "msbuild-sdks": { "Microsoft.Build.Traversal": "4.1.0" }\n}\n'
    const root = checkout(original)

    const restore = await relaxDotnetSdkPin(root)
    expect(JSON.parse(readFileSync(join(root, "global.json"), "utf8"))).toEqual(
      {
        sdk: { version: "10.0.100", rollForward: "latestMajor" },
        "msbuild-sdks": { "Microsoft.Build.Traversal": "4.1.0" },
      },
    )

    await restore()
    expect(readFileSync(join(root, "global.json"), "utf8")).toBe(original)
  })

  it.each([
    ["no global.json", undefined],
    ["a global.json with no SDK version", '{ "msbuild-sdks": {} }'],
    ["a global.json that does not parse", '{ "sdk": { "version": "8.0.100" '],
  ])("changes nothing with %s", async (_, globalJson) => {
    const root = checkout(globalJson)

    const restore = await relaxDotnetSdkPin(root)
    await restore()

    if (globalJson === undefined) {
      expect(() => readFileSync(join(root, "global.json"))).toThrow()
    } else {
      expect(readFileSync(join(root, "global.json"), "utf8")).toBe(globalJson)
    }
  })

  it("writes nothing through a global.json symlink that the repository commits", async () => {
    const outside = checkout()
    const target = join(outside, "global.json")
    writeFileSync(target, '{ "sdk": { "version": "8.0.100" } }')
    const root = checkout()
    mkdirSync(join(root, "sub"))
    symlinkSync(target, join(root, "global.json"))

    const restore = await relaxDotnetSdkPin(root)
    await restore()

    expect(readFileSync(target, "utf8")).toBe(
      '{ "sdk": { "version": "8.0.100" } }',
    )
  })
})
