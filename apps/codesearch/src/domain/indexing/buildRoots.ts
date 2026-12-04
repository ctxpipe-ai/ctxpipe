import { lstat, mkdir, realpath, rm, rmdir } from "node:fs/promises"
import { join, posix } from "node:path"

import { parse } from "yaml"
import { z } from "zod"

import {
  inCheckoutFolder,
  readCheckoutText,
  readContainedDirectory,
  replaceCheckoutFile,
} from "../repositories/paths.js"
import { SKIP_DIRS } from "./detectLanguages.js"

/**
 * The checkout-relative paths of the files with one of these names (or a
 * name that the function accepts). Build output, vendored folders, hidden
 * folders and the folders that `skipDir` names are skipped. Each folder is
 * listed as hostile data (ADR-079, decision 4): a folder that a job replaced
 * with a symlink is not followed.
 */
export async function findBuildFiles(
  checkoutPath: string,
  names: ReadonlySet<string> | ((name: string) => boolean),
  skipDir: (name: string) => boolean = () => false,
): Promise<Array<{ dir: string; name: string }>> {
  const matches =
    typeof names === "function" ? names : (name: string) => names.has(name)
  const found: Array<{ dir: string; name: string }> = []
  const realCheckout = await realpath(checkoutPath)
  const queue = [""]
  while (queue.length > 0) {
    const dir = queue.shift() as string
    const entries = await readContainedDirectory(
      realCheckout,
      join(realCheckout, dir),
    )
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (
          !SKIP_DIRS.has(entry.name) &&
          !entry.name.startsWith(".") &&
          !skipDir(entry.name)
        ) {
          queue.push(dir === "" ? entry.name : `${dir}/${entry.name}`)
        }
      } else if (entry.isFile() && matches(entry.name)) {
        found.push({ dir, name: entry.name })
      }
    }
  }
  return found
}

const GRADLE_FILES = new Set([
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
])

/**
 * The checkout-relative folders (`""` is the checkout root) where scip-java
 * must run, one by one:
 *
 * - Gradle: each folder with a settings file (except `buildSrc`, which is
 *   part of the build above), and each topmost folder with a Gradle file.
 *   Gradle finds the settings file of a build in the folders above, so a
 *   build file below is part of that build. A nested settings file starts
 *   a build of its own; when the build above includes it, the merge
 *   removes the duplicate documents.
 * - Maven: each `pom.xml` that no other `pom.xml` lists in its `<modules>`.
 *   A reactor builds its modules. The default build turns on no profile, so
 *   a module that only a profile lists is a root of its own.
 */
export async function findJavaRoots(checkoutPath: string): Promise<string[]> {
  const files = await findBuildFiles(
    checkoutPath,
    new Set([...GRADLE_FILES, "pom.xml"]),
  )
  const gradleDirs = files.flatMap(({ dir, name }) =>
    GRADLE_FILES.has(name) ? [dir] : [],
  )
  const settingsDirs = files.flatMap(({ dir, name }) =>
    name.startsWith("settings.gradle") && !/(^|\/)buildSrc$/.test(dir)
      ? [dir]
      : [],
  )
  const gradleRoots = [
    ...settingsDirs,
    ...gradleDirs.filter(
      (dir) => !gradleDirs.some((other) => isBelow(dir, other)),
    ),
  ]
  const pomDirs = files.flatMap(({ dir, name }) =>
    name === "pom.xml" ? [dir] : [],
  )
  const modules = new Set<string>()
  for (const dir of pomDirs) {
    const pom = await readCheckoutText(checkoutPath, posix.join(dir, "pom.xml"))
    for (const [, module] of pom
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<profiles>[\s\S]*?<\/profiles>/g, "")
      .matchAll(/<module>([^<]+)<\/module>/g)) {
      const path = posix
        .join(dir, (module as string).trim())
        .replace(/\/[^/]+\.xml$/, "")
      modules.add(path === "." ? "" : path)
    }
  }
  const mavenRoots = pomDirs.filter((dir) => !modules.has(dir))
  return [...new Set([...gradleRoots, ...mavenRoots])].sort()
}

/** `dir` is in `other`, and is not `other`. */
function isBelow(dir: string, other: string): boolean {
  return dir !== other && (other === "" || dir.startsWith(`${other}/`))
}

const pubspecSchema = z.object({
  name: z.string().regex(/^[A-Za-z_]\w*$/),
  environment: z.object({ sdk: z.string().optional() }).loose().nullish(),
})

type DartPackage = {
  dir: string
  name: string
  languageVersion?: string
}

/**
 * Each Dart package of the checkout (a `pubspec.yaml`), and the pubspecs that
 * do not parse or have no name. The language version is the lower bound of
 * the SDK constraint (`>=2.19.0 <4.0.0` and `^2.19.0` give `2.19`).
 */
export async function findDartPackages(
  checkoutPath: string,
): Promise<{ packages: DartPackage[]; unreadable: string[] }> {
  const packages: DartPackage[] = []
  const unreadable: string[] = []
  for (const { dir } of await findBuildFiles(
    checkoutPath,
    new Set(["pubspec.yaml"]),
  )) {
    const pubspec = await readPubspec(
      checkoutPath,
      posix.join(dir, "pubspec.yaml"),
    )
    if (!pubspec) {
      unreadable.push(dir)
      continue
    }
    const languageVersion = pubspec.environment?.sdk?.match(/\d+\.\d+/)?.[0]
    packages.push({
      dir,
      name: pubspec.name,
      ...(languageVersion ? { languageVersion } : {}),
    })
  }
  return { packages, unreadable }
}

async function readPubspec(
  checkoutPath: string,
  relativePath: string,
): Promise<z.infer<typeof pubspecSchema> | null> {
  try {
    const parsed = pubspecSchema.safeParse(
      parse(await readCheckoutText(checkoutPath, relativePath)),
    )
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

const GENERATOR = "ctxpipe-codesearch"

/**
 * Write `.dart_tool/package_config.json` in each package folder, as
 * `dart pub get` does, but with no download: the config names the package
 * and the other packages of the checkout. When two packages have one name,
 * the first one is used, but each config names its own package. A config
 * that pub wrote stays; one that an earlier run left is replaced. A
 * symlinked `.dart_tool` or config stays, and the package gets no config.
 * The cleanup removes the configs and the `.dart_tool` folders that the run
 * made.
 */
export async function writeDartPackageConfigs(
  checkoutPath: string,
  packages: readonly DartPackage[],
): Promise<() => Promise<void>> {
  const written: Array<{ dir: string; madeToolDir: boolean }> = []
  const toolDir = (dir: string) => posix.join(dir, ".dart_tool")
  const cleanup = async () => {
    // A job wrote the checkout: each removal stays in it.
    for (const { dir, madeToolDir } of written) {
      if (madeToolDir) {
        await inCheckoutFolder(checkoutPath, dir, (real) =>
          rm(join(real, ".dart_tool"), { recursive: true, force: true }),
        ).catch(ignoreNotFound)
      } else {
        await inCheckoutFolder(checkoutPath, toolDir(dir), (real) =>
          rm(join(real, "package_config.json"), { force: true }),
        ).catch(ignoreNotFound)
        await inCheckoutFolder(checkoutPath, dir, (real) =>
          rmdir(join(real, ".dart_tool")).catch(() => undefined),
        ).catch(ignoreNotFound)
      }
    }
  }
  try {
    for (const own of packages) {
      // Each write is contained (`inCheckoutFolder`): a symlink at a segment
      // of the package folder, at `.dart_tool` or at the config is never
      // followed, and the package gets no config.
      const state = await inCheckoutFolder(
        checkoutPath,
        own.dir,
        async (real) => {
          const toolStat = await lstat(join(real, ".dart_tool")).catch(
            () => undefined,
          )
          if (!toolStat) {
            await mkdir(join(real, ".dart_tool"))
            return "made" as const
          }
          return toolStat.isDirectory() ? ("kept" as const) : undefined
        },
      ).catch(ignoreNotFound)
      if (state === undefined) continue
      if (state === "kept") {
        const configPath = posix.join(toolDir(own.dir), "package_config.json")
        const replace = await inCheckoutFolder(
          checkoutPath,
          toolDir(own.dir),
          async (real) => {
            const configStat = await lstat(
              join(real, "package_config.json"),
            ).catch(() => undefined)
            if (
              configStat &&
              !(
                configStat.isFile() &&
                (await isOwnConfig(checkoutPath, configPath))
              )
            )
              return false
            await rm(join(real, "package_config.json"), { force: true })
            return true
          },
        ).catch(ignoreNotFound)
        if (!replace) continue
      }
      written.push({ dir: own.dir, madeToolDir: state === "made" })
      const names = new Set<string>()
      const entries = [own, ...packages].flatMap((pkg) => {
        if (names.has(pkg.name)) return []
        names.add(pkg.name)
        return [
          {
            name: pkg.name,
            rootUri: `${posix.relative(toolDir(own.dir), pkg.dir)}/`,
            packageUri: "lib/",
            ...(pkg.languageVersion
              ? { languageVersion: pkg.languageVersion }
              : {}),
          },
        ]
      })
      await replaceCheckoutFile(
        checkoutPath,
        posix.join(toolDir(own.dir), "package_config.json"),
        JSON.stringify({
          configVersion: 2,
          generator: GENERATOR,
          packages: entries,
        }),
      )
    }
  } catch (error) {
    await cleanup()
    throw error
  }
  return cleanup
}

/** A refusal of {@link inCheckoutFolder}: a symlink at a segment, or no folder. */
function ignoreNotFound(error: unknown): undefined {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
  throw error
}

/** A config that an earlier run of this code wrote. */
async function isOwnConfig(
  checkoutPath: string,
  relativePath: string,
): Promise<boolean> {
  try {
    const text = await readCheckoutText(checkoutPath, relativePath)
    return JSON.parse(text).generator === GENERATOR
  } catch {
    return false
  }
}
