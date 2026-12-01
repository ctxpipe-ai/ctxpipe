import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  prepareDotnetCheckout,
  relaxDotnetSdkPin,
  splitEmptyTargetFrameworks,
} from "./dotnetProjects.js"

const temporaryDirectories: string[] = []

function checkout(globalJson?: string): string {
  const root = mkdtempSync(join(tmpdir(), "dotnet-projects-"))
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
    [
      "comments, a trailing comma and a byte order mark",
      '\uFEFF{\n  // the SDK of CI\n  "sdk": { "version": "8.0.100", /* pinned */ },\n}\n',
    ],
  ])("reads a global.json with %s, as .NET does", async (_, original) => {
    const root = checkout(original)

    const restore = await relaxDotnetSdkPin(root)
    expect(JSON.parse(readFileSync(join(root, "global.json"), "utf8"))).toEqual(
      {
        sdk: { version: "8.0.100", rollForward: "latestMajor" },
      },
    )

    await restore()
    expect(readFileSync(join(root, "global.json"))).toEqual(
      Buffer.from(original),
    )
  })

  it("relaxes a nested global.json beside a sub-solution too", async () => {
    const root = checkout()
    mkdirSync(join(root, "tools"))
    writeFileSync(
      join(root, "tools/global.json"),
      '{ "sdk": { "version": "9.0.100" } }',
    )

    const restore = await relaxDotnetSdkPin(root)
    expect(
      JSON.parse(readFileSync(join(root, "tools/global.json"), "utf8")).sdk
        .rollForward,
    ).toBe("latestMajor")
    await restore()
    expect(readFileSync(join(root, "tools/global.json"), "utf8")).toBe(
      '{ "sdk": { "version": "9.0.100" } }',
    )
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
    symlinkSync(target, join(root, "global.json"))

    const restore = await relaxDotnetSdkPin(root)
    await restore()

    expect(readFileSync(target, "utf8")).toBe(
      '{ "sdk": { "version": "8.0.100" } }',
    )
  })
})

describe("prepareDotnetCheckout", () => {
  it.each([
    ["global.json", '{ "sdk": { "version": "8.0.100" } }'],
    [
      "App.csproj",
      "<Project><PropertyGroup><TargetFrameworks>$(Extra);net10.0</TargetFrameworks></PropertyGroup></Project>",
    ],
  ])(
    "writes nothing outside the checkout when the run replaces the folder of a %s with a symlink",
    async (name, content) => {
      // scip-dotnet runs repository code before the restore, and that code
      // can swap the folder of a changed file for a symlink to another folder.
      const outside = checkout()
      const root = checkout()
      mkdirSync(join(root, "src"))
      writeFileSync(join(root, "src", name), content)

      const restore = await prepareDotnetCheckout(root)
      renameSync(join(root, "src"), join(root, "src-moved"))
      symlinkSync(outside, join(root, "src"))
      await restore().catch(() => undefined)

      expect(readdirSync(outside)).toEqual([])
    },
  )
})

describe("splitEmptyTargetFrameworks", () => {
  it("splits a TargetFrameworks that starts with a property and a semicolon, and puts the bytes back", async () => {
    const root = checkout()
    const project =
      "\uFEFF<Project Sdk=\"Microsoft.NET.Sdk\">\n  <PropertyGroup>\n    <TargetFrameworks Condition=\" '$(OS)' == 'Windows_NT' \">net48</TargetFrameworks>\n    <TargetFrameworks>$(TargetFrameworks);net10.0;net9.0</TargetFrameworks>\n  </PropertyGroup>\n</Project>\n"
    const props =
      "<Project>\n  <PropertyGroup>\n    <TargetFrameworks Condition=\" '$(Lib)' == 'true' \">\n      $(ExtraFrameworks);\n      netstandard2.0\n    </TargetFrameworks>\n  </PropertyGroup>\n</Project>\n"
    mkdirSync(join(root, "src/App"), { recursive: true })
    writeFileSync(join(root, "src/App/App.csproj"), project)
    writeFileSync(join(root, "Directory.Build.props"), props)

    const restore = await splitEmptyTargetFrameworks(root)
    const app = readFileSync(join(root, "src/App/App.csproj"), "utf8")
    expect(app).toContain(
      `<TargetFrameworks Condition="'$(TargetFrameworks)' != ''">$(TargetFrameworks);net10.0;net9.0</TargetFrameworks><TargetFrameworks Condition="'$(TargetFrameworks)' == ''">net10.0;net9.0</TargetFrameworks>`,
    )
    expect(app.startsWith("\uFEFF")).toBe(true)
    expect(readFileSync(join(root, "Directory.Build.props"), "utf8")).toContain(
      `<TargetFrameworks Condition="( '$(Lib)' == 'true' ) and '$(ExtraFrameworks)' != ''">$(ExtraFrameworks);\n      netstandard2.0\n    </TargetFrameworks><TargetFrameworks Condition="( '$(Lib)' == 'true' ) and '$(ExtraFrameworks)' == ''">\n      netstandard2.0\n    </TargetFrameworks>`,
    )

    await restore()
    expect(readFileSync(join(root, "src/App/App.csproj"), "utf8")).toBe(project)
    expect(readFileSync(join(root, "Directory.Build.props"), "utf8")).toBe(
      props,
    )
  })

  it("leaves a list with no leading property", async () => {
    const root = checkout()
    const project =
      "<Project>\n  <PropertyGroup>\n    <TargetFrameworks>net8.0;$(TargetFrameworks)</TargetFrameworks>\n  </PropertyGroup>\n</Project>\n"
    writeFileSync(join(root, "App.fsproj"), project)

    const restore = await splitEmptyTargetFrameworks(root)
    expect(readFileSync(join(root, "App.fsproj"), "utf8")).toBe(project)
    await restore()
  })

  it("splits a TargetFrameworks whose condition holds a >", async () => {
    const root = checkout()
    const project =
      "<Project>\n  <PropertyGroup>\n    <TargetFrameworks Condition=\"'$(MSBuildVersion)' >= '17.0'\">$(A);net9.0</TargetFrameworks>\n  </PropertyGroup>\n</Project>\n"
    writeFileSync(join(root, "App.csproj"), project)

    const restore = await splitEmptyTargetFrameworks(root)
    expect(readFileSync(join(root, "App.csproj"), "utf8")).toContain(
      `<TargetFrameworks Condition="('$(MSBuildVersion)' >= '17.0') and '$(A)' == ''">net9.0</TargetFrameworks>`,
    )
    await restore()
  })

  // `and` binds before `or` in MSBuild, so the old condition keeps its
  // parentheses. A condition in single quotes can hold double quotes.
  it("keeps an or condition whole, and splits a condition in single quotes", async () => {
    const root = checkout()
    const project =
      "<Project>\n  <PropertyGroup>\n    <TargetFrameworks Condition=\"'$(C)' == 'Debug' or '$(C)' == 'Release'\">$(A);net9.0</TargetFrameworks>\n    <TargetFrameworks Condition='$(Pack) == \"true\"'>$(B);net8.0</TargetFrameworks>\n  </PropertyGroup>\n</Project>\n"
    writeFileSync(join(root, "App.csproj"), project)

    const restore = await splitEmptyTargetFrameworks(root)
    const text = readFileSync(join(root, "App.csproj"), "utf8")
    expect(text).toContain(
      `<TargetFrameworks Condition="('$(C)' == 'Debug' or '$(C)' == 'Release') and '$(A)' == ''">net9.0</TargetFrameworks>`,
    )
    expect(text).toContain(
      `<TargetFrameworks Condition="($(Pack) == &quot;true&quot;) and '$(B)' != ''">$(B);net8.0</TargetFrameworks><TargetFrameworks Condition="($(Pack) == &quot;true&quot;) and '$(B)' == ''">net8.0</TargetFrameworks>`,
    )
    await restore()
    expect(readFileSync(join(root, "App.csproj"), "utf8")).toBe(project)
  })
})
