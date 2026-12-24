import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import { detectLanguages, type ScipIndexerId } from "./detectLanguages.js"

const temporaryDirectories: string[] = []

function createCheckout(): string {
  const path = mkdtempSync(join(tmpdir(), "detect-languages-"))
  temporaryDirectories.push(path)
  return path
}

function touch(checkoutPath: string, relativePath: string): void {
  const path = join(checkoutPath, relativePath)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, "")
}

afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) {
    rmSync(path, { recursive: true, force: true })
  }
})

describe("detectLanguages", () => {
  it.each<[ScipIndexerId, string]>([
    ["go", "go.mod"],
    ["typescript", "tsconfig.json"],
    ["typescript", "jsconfig.json"],
    ["python", "pyproject.toml"],
    ["python", "setup.py"],
    ["python", "requirements.txt"],
    ["python", "setup.cfg"],
    ["java", "pom.xml"],
    ["java", "build.gradle"],
    ["java", "build.gradle.kts"],
    ["java", "settings.gradle"],
    ["java", "settings.gradle.kts"],
    ["rust", "Cargo.toml"],
    ["clang", "compile_commands.json"],
    ["clang", "CMakeLists.txt"],
    ["dart", "pubspec.yaml"],
    ["php", "composer.json"],
  ])("detects %s from %s", async (indexer, marker) => {
    const checkoutPath = createCheckout()
    touch(checkoutPath, marker)

    expect(await detectLanguages(checkoutPath)).toEqual([indexer])
  })

  it("does not select typescript from bare package.json without tsconfig/jsconfig", async () => {
    const checkoutPath = createCheckout()
    touch(checkoutPath, "package.json")
    touch(checkoutPath, join("src", "index.js"))

    expect(await detectLanguages(checkoutPath)).toEqual([])
  })

  it.each(["tsconfig.json", "jsconfig.json"] as const)(
    "selects typescript from nested-only %s",
    async (marker) => {
      const checkoutPath = createCheckout()
      touch(checkoutPath, join("packages", "x", marker))
      touch(checkoutPath, join("apps", "foo", "package.json"))

      expect(await detectLanguages(checkoutPath)).toEqual(["typescript"])
    },
  )

  it("still selects typescript when root tsconfig.json exists alongside nested configs", async () => {
    const checkoutPath = createCheckout()
    touch(checkoutPath, "tsconfig.json")
    touch(checkoutPath, join("packages", "x", "tsconfig.json"))
    touch(checkoutPath, join("apps", "foo", "jsconfig.json"))

    expect(await detectLanguages(checkoutPath)).toEqual(["typescript"])
  })

  it.each<[ScipIndexerId, string]>([
    ["ruby", "app.rb"],
    ["ruby", "types.rbi"],
    ["dotnet", "project.csproj"],
    ["dotnet", "project.sln"],
    ["dotnet", "project.vbproj"],
    ["dotnet", "project.fsproj"],
    ["php", "source.php"],
    ["java", "App.scala"],
    ["java", "Main.kt"],
  ])("detects %s from %s files", async (indexer, marker) => {
    const checkoutPath = createCheckout()
    touch(checkoutPath, join("src", marker))

    expect(await detectLanguages(checkoutPath)).toEqual([indexer])
  })

  // scip-ruby (Sorbet) reads only .rb and .rbi files. With none, it exits 1
  // ("pass either `-e` or at least one folder or ruby file").
  it("does not select ruby from a Gemfile, a gemspec or rake files with no .rb or .rbi file", async () => {
    const checkoutPath = createCheckout()
    touch(checkoutPath, "Gemfile")
    touch(checkoutPath, "Gemfile.lock")
    touch(checkoutPath, "Rakefile")
    touch(checkoutPath, "project.gemspec")
    touch(checkoutPath, join("tools", "protogem", "Gemfile"))
    touch(checkoutPath, join("lib", "tasks", "build.rake"))

    expect(await detectLanguages(checkoutPath)).toEqual([])
  })

  it("does not select clang from bare C/C++ sources without a compilation database", async () => {
    const checkoutPath = createCheckout()
    touch(checkoutPath, join("pkg", "cni", "source.c"))
    touch(checkoutPath, join("pkg", "cni", "source.h"))

    expect(await detectLanguages(checkoutPath)).toEqual([])
  })

  it("detects nested Go modules and JVM markers beyond one directory level", async () => {
    const checkoutPath = createCheckout()
    touch(checkoutPath, join("staging", "src", "k8s.io", "api", "go.mod"))
    touch(checkoutPath, join("hack", "tools", "build.gradle.kts"))
    touch(checkoutPath, join("third_party", "lib", "Foo.scala"))

    expect(await detectLanguages(checkoutPath)).toEqual(["go", "java"])
  })

  it("detects Debian packaging from the debian directory", async () => {
    const checkoutPath = createCheckout()
    mkdirSync(join(checkoutPath, "debian"))

    expect(await detectLanguages(checkoutPath)).toEqual(["debian"])
  })

  it("skips node_modules and .git when scanning", async () => {
    const checkoutPath = createCheckout()
    touch(checkoutPath, join("node_modules", "pkg", "go.mod"))
    touch(checkoutPath, join(".git", "go.mod"))

    expect(await detectLanguages(checkoutPath)).toEqual([])
  })

  it("returns indexers in stable family order without duplicates", async () => {
    const checkoutPath = createCheckout()
    for (const marker of [
      "composer.json",
      "Cargo.toml",
      "tsconfig.json",
      "go.mod",
      "pom.xml",
      "pyproject.toml",
      "CMakeLists.txt",
      "app.rb",
      "project.csproj",
      "pubspec.yaml",
    ]) {
      touch(checkoutPath, marker)
    }
    mkdirSync(join(checkoutPath, "debian"))

    expect(await detectLanguages(checkoutPath)).toEqual([
      "go",
      "typescript",
      "python",
      "java",
      "rust",
      "clang",
      "ruby",
      "dotnet",
      "dart",
      "php",
      "debian",
    ])
  })

  it("still finds root go.mod when an early large subtree exists", async () => {
    const checkoutPath = createCheckout()
    touch(checkoutPath, "go.mod")
    for (let i = 0; i < 50; i += 1) {
      touch(checkoutPath, join("bulk", `f${i}`, "placeholder.txt"))
    }
    touch(checkoutPath, join("staging", "src", "k8s.io", "api", "go.mod"))

    expect(await detectLanguages(checkoutPath)).toEqual(["go"])
  })

  it("returns no indexers for a missing checkout", async () => {
    expect(await detectLanguages(join(tmpdir(), "missing-checkout"))).toEqual(
      [],
    )
  })
})
