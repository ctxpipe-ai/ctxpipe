import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  symlinkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  findDartPackages,
  findDotnetRoots,
  findJavaRoots,
  writeDartPackageConfigs,
} from "./buildRoots.js"

const temporaryDirectories: string[] = []

function checkout(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "build-roots-"))
  temporaryDirectories.push(root)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  return root
}

afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) {
    rmSync(path, { recursive: true, force: true })
  }
})

const pom = (...modules: string[]) =>
  `<project><modules>${modules.map((module) => `<module>${module}</module>`).join("")}</modules></project>`

describe("findJavaRoots", () => {
  it("gives a nested Gradle build with its own settings file as a root of its own", async () => {
    const root = checkout({
      "settings.gradle.kts": 'include(":app")\n',
      "app/build.gradle.kts": "",
      "samples/demo/settings.gradle": "",
      "samples/demo/build.gradle": "",
      "buildSrc/settings.gradle.kts": "",
      "buildSrc/build.gradle.kts": "",
    })

    expect(await findJavaRoots(root)).toEqual(["", "samples/demo"])
  })

  it("gives the topmost folder of a Gradle multi-project in a subfolder", async () => {
    const root = checkout({
      "README.md": "a repository with its build in a subfolder",
      "server/settings.gradle.kts": 'include(":app", ":lib")\n',
      "server/build.gradle.kts": "",
      "server/app/build.gradle.kts": "",
      "server/lib/build.gradle": "",
      "server/buildSrc/build.gradle.kts": "",
    })

    expect(await findJavaRoots(root)).toEqual(["server"])
  })

  it("gives a Maven reactor once, and each pom that no reactor lists", async () => {
    const root = checkout({
      "pom.xml": `<project><!-- <modules><module>old</module></modules> -->${pom("core", " api/pom.xml ")}<profiles><profile>${pom("extra")}</profile></profiles></project>`,
      "core/pom.xml": pom("nested"),
      "core/nested/pom.xml": pom(),
      "api/pom.xml": pom(),
      "extra/pom.xml": pom(),
      "old/pom.xml": pom(),
      "examples/demo/pom.xml": pom(),
    })

    expect(await findJavaRoots(root)).toEqual([
      "",
      "examples/demo",
      "extra",
      "old",
    ])
  })

  it("gives nested Maven and Gradle builds as roots of their own", async () => {
    const root = checkout({
      "parent/pom.xml": pom("../shared", "../service"),
      "shared/pom.xml": pom(),
      "service/pom.xml": pom(),
      "android/build.gradle": "",
      "android/app/build.gradle": "",
      // A Maven project inside a Gradle build is not part of that build.
      "android/tools/codegen/pom.xml": pom(),
      // A Gradle build inside a Maven reactor folder is not part of it.
      "service/plugin/settings.gradle": "",
      "node_modules/pkg/android/build.gradle": "",
      ".github/pom.xml": pom(),
      "app/target/classes/pom.xml": pom(),
    })

    expect(await findJavaRoots(root)).toEqual([
      "android",
      "android/tools/codegen",
      "parent",
      "service/plugin",
    ])
  })

  it("gives no root when the Java or Kotlin files have no Maven or Gradle build", async () => {
    const root = checkout({ "src/Main.kt": "fun main() {}\n" })

    expect(await findJavaRoots(root)).toEqual([])
  })
})

const sln = (...projects: string[]) =>
  `Microsoft Visual Studio Solution File, Format Version 12.00\n${projects
    .map(
      (path, i) =>
        `Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "P${i}", "${path}", "{00000000-0000-0000-0000-00000000000${i}}"\nEndProject\n`,
    )
    .join("")}Global\nEndGlobal\n`

describe("findDotnetRoots", () => {
  // scip-dotnet leaves out the files outside its folder, so a project that
  // a solution lists from a sibling folder (`..\shared`) is a root too.
  it("gives each solution, and each project that no solution at or above it lists", async () => {
    const root = checkout({
      "README.md": "C# only in subfolders",
      "src/App.sln": sln("App\\App.csproj", "..\\shared\\Shared.csproj"),
      "src/App/App.csproj": "<Project/>",
      "shared/Shared.csproj": "<Project/>",
      "tools/Tools.slnx":
        '<Solution>\n  <Project Path="Gen/Gen.vbproj" />\n  <!-- <Project Path="Old/Old.csproj" /> -->\n</Solution>\n',
      "tools/Gen/Gen.vbproj": "<Project/>",
      "tools/Old/Old.csproj": "<Project/>",
      "tests/fixtures/Broken/Broken.csproj": "<Project/>",
      "tests/fixtures/Other/Other.vbproj": "<Project/>",
      "lib/Lib.fsproj": "<Project/>",
      "bin/Debug/Copy.csproj": "<Project/>",
      "node_modules/pkg/x.csproj": "<Project/>",
    })

    expect(await findDotnetRoots(root)).toEqual([
      "shared/Shared.csproj",
      "src/App.sln",
      "tests/fixtures/Broken/Broken.csproj",
      "tests/fixtures/Other/Other.vbproj",
      "tools/Old/Old.csproj",
      "tools/Tools.slnx",
    ])
  })

  it("gives no root when the checkout has no solution or project", async () => {
    const root = checkout({ "scripts/build.cs": "class A {}" })

    expect(await findDotnetRoots(root)).toEqual([])
  })
})

describe("findDartPackages", () => {
  it("gives each package with its name and language version, and the pubspecs that do not parse", async () => {
    const root = checkout({
      "pubspec.yaml":
        "name: app\nenvironment:\n  sdk: '>=2.19.0 <4.0.0'\ndependencies:\n  shared:\n    path: packages/shared\n",
      "packages/shared/pubspec.yaml":
        "name: shared # the shared code\nenvironment:\n  sdk: ^3.5.0\n",
      "packages/shared/example/pubspec.yaml": "name: example\n",
      "packages/broken/pubspec.yaml": "name: [\n",
      "packages/nameless/pubspec.yaml": "description: no name\n",
      ".dart_tool/pub/pubspec.yaml": "name: cached\n",
      "build/web/pubspec.yaml": "name: output\n",
    })

    expect(await findDartPackages(root)).toEqual({
      packages: [
        { dir: "", name: "app", languageVersion: "2.19" },
        { dir: "packages/shared", name: "shared", languageVersion: "3.5" },
        { dir: "packages/shared/example", name: "example" },
      ],
      unreadable: ["packages/broken", "packages/nameless"],
    })
  })
})

describe("writeDartPackageConfigs", () => {
  it("writes a package config for each package from the packages of the repository, and removes it", async () => {
    const root = checkout({
      ".gitignore": ".dart_tool/\n",
      "pubspec.yaml": "name: app\n",
      "packages/shared/pubspec.yaml": "name: shared\n",
      "packages/example/pubspec.yaml": "name: example\n",
      "packages/example/lib/keep.txt": "",
      "apps/example/pubspec.yaml": "name: example\n",
    })
    const packages = [
      { dir: "", name: "app", languageVersion: "3.0" },
      { dir: "packages/shared", name: "shared", languageVersion: "3.5" },
      { dir: "packages/example", name: "example" },
      { dir: "apps/example", name: "example" },
    ]

    const cleanup = await writeDartPackageConfigs(root, packages)
    const config = (dir: string) =>
      JSON.parse(
        readFileSync(join(root, dir, ".dart_tool/package_config.json"), "utf8"),
      )

    expect(config("")).toEqual({
      configVersion: 2,
      generator: "ctxpipe-codesearch",
      packages: [
        {
          name: "app",
          rootUri: "../",
          packageUri: "lib/",
          languageVersion: "3.0",
        },
        {
          name: "shared",
          rootUri: "../packages/shared/",
          packageUri: "lib/",
          languageVersion: "3.5",
        },
        {
          name: "example",
          rootUri: "../packages/example/",
          packageUri: "lib/",
        },
      ],
    })
    // Two packages have one name: each config names its own package.
    expect(config("apps/example").packages).toEqual([
      { name: "example", rootUri: "../", packageUri: "lib/" },
      {
        name: "app",
        rootUri: "../../../",
        packageUri: "lib/",
        languageVersion: "3.0",
      },
      {
        name: "shared",
        rootUri: "../../../packages/shared/",
        packageUri: "lib/",
        languageVersion: "3.5",
      },
    ])

    await cleanup()
    for (const { dir } of packages) {
      expect(existsSync(join(root, dir, ".dart_tool"))).toBe(false)
    }
    expect(existsSync(join(root, "packages/example/lib/keep.txt"))).toBe(true)
  })

  it("keeps a package config that pub wrote, and replaces one that an earlier run left", async () => {
    const pubConfig = '{"configVersion":2,"generator":"pub","packages":[]}'
    const root = checkout({
      "a/.dart_tool/package_config.json": pubConfig,
      "a/.dart_tool/pub/bin/cache.txt": "",
      "b/.dart_tool/package_config.json":
        '{"configVersion":2,"generator":"ctxpipe-codesearch","packages":[]}',
    })

    const cleanup = await writeDartPackageConfigs(root, [
      { dir: "a", name: "a" },
      { dir: "b", name: "b" },
    ])
    expect(
      readFileSync(join(root, "a/.dart_tool/package_config.json"), "utf8"),
    ).toBe(pubConfig)
    expect(
      JSON.parse(
        readFileSync(join(root, "b/.dart_tool/package_config.json"), "utf8"),
      ).packages,
    ).toHaveLength(2)

    await cleanup()
    expect(
      readFileSync(join(root, "a/.dart_tool/package_config.json"), "utf8"),
    ).toBe(pubConfig)
    expect(existsSync(join(root, "b/.dart_tool"))).toBe(false)
  })

  it("writes no config through a symlink that the repository commits", async () => {
    const outside = checkout({})
    const root = checkout({
      "a/pubspec.yaml": "name: a\n",
      "b/pubspec.yaml": "name: b\n",
      "b/.dart_tool/keep.txt": "",
    })
    symlinkSync(outside, join(root, "a/.dart_tool"))
    symlinkSync(
      join(outside, "planted.json"),
      join(root, "b/.dart_tool/package_config.json"),
    )

    const cleanup = await writeDartPackageConfigs(root, [
      { dir: "a", name: "a" },
      { dir: "b", name: "b" },
    ])
    await cleanup()

    expect(readdirSync(outside)).toEqual([])
    expect(lstatSync(join(root, "a/.dart_tool")).isSymbolicLink()).toBe(true)
    expect(
      lstatSync(
        join(root, "b/.dart_tool/package_config.json"),
      ).isSymbolicLink(),
    ).toBe(true)
  })
})
