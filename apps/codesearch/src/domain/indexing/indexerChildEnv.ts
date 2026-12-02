const INDEXER_CHILD_ENV_ALLOWLIST = [
  // Process / runtime (non-secret; many toolchains derive caches from HOME)
  "PATH",
  "HOME",
  "USER",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "CI",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  // Java / .NET / Rust / Dart / PHP tool homes set by the codesearch image
  "JAVA_HOME",
  "DOTNET_ROOT",
  "NUGET_PACKAGES",
  "DOTNET_CLI_HOME",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "RUSTUP_TOOLCHAIN",
  "RUSTUP_AUTO_INSTALL",
  // The toolchain and compiler pins of the image
  "RUSTC",
  "RUSTC_WRAPPER",
  "RUSTC_WORKSPACE_WRAPPER",
  "CARGO_BUILD_RUSTC_WRAPPER",
  "CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER",
  "PUB_CACHE",
  "COMPOSER_HOME",
  "COMPOSER_ALLOW_SUPERUSER",
  // Go
  "GOROOT",
  "GOPATH",
  "GOBIN",
  "GOTOOLCHAIN",
  "GOWORK",
  "GOMODCACHE",
  "GOCACHE",
  "GOPROXY",
  "GOSUMDB",
  "GO111MODULE",
  "GOMAXPROCS",
  "GOGC",
  // Node / Python / Ruby
  "npm_config_cache",
  "NPM_CONFIG_CACHE",
  "PIP_CACHE_DIR",
  "PYTHONUSERBASE",
  "PYTHONPATH",
  "GEM_HOME",
  "GEM_PATH",
  "BUNDLE_PATH",
  "BUNDLE_APP_CONFIG",
] as const

/** Writable Go cache root when neither GOPATH nor GOMODCACHE is set and HOME is missing. */
const DEFAULT_GO_CACHE_ROOT = "/tmp/ctxpipe-go"

function copyAllowedIndexerEnv(
  target: Record<string, string | undefined>,
  source: Record<string, string | undefined>,
): void {
  for (const key of INDEXER_CHILD_ENV_ALLOWLIST) {
    if (!Object.hasOwn(source, key)) continue
    const value = source[key]
    if (value === undefined) {
      delete target[key]
    } else {
      target[key] = value
    }
  }
}

function applyGoCacheDefaults(env: Record<string, string | undefined>): void {
  const hasGopath = env.GOPATH != null && env.GOPATH !== ""
  const hasGomodcache = env.GOMODCACHE != null && env.GOMODCACHE !== ""
  if (hasGopath || hasGomodcache) return

  const home = env.HOME != null && env.HOME !== "" ? env.HOME : null
  const root = home ? `${home}/go` : DEFAULT_GO_CACHE_ROOT
  env.GOPATH = root
  env.GOMODCACHE = `${root}/pkg/mod`
  if (env.GOCACHE == null || env.GOCACHE === "") {
    env.GOCACHE = home
      ? `${home}/.cache/go-build`
      : `${DEFAULT_GO_CACHE_ROOT}/cache`
  }
}

/**
 * Env for repository-controlled indexer subprocesses.
 * Starts from a narrow toolchain allowlist rather than inheriting service env,
 * then caps Go process parallelism (`GOMAXPROCS=2`) and trades some GC CPU for
 * a smaller heap (`GOGC=50`) unless the caller already set those vars.
 * It always turns off the .NET SDK telemetry, first-run steps, MSBuild server,
 * MSBuild node reuse and shared compiler server.
 *
 * This limits env leakage only; build-aware indexers still execute repository
 * code with the service user and filesystem access. It is not a sandbox.
 */
export function indexerChildEnv(
  env?: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = {}
  copyAllowedIndexerEnv(merged, process.env)
  if (env) copyAllowedIndexerEnv(merged, env)

  if (merged.GOMAXPROCS == null || merged.GOMAXPROCS === "") {
    merged.GOMAXPROCS = "2"
  }
  if (merged.GOGC == null || merged.GOGC === "") {
    merged.GOGC = "50"
  }
  applyGoCacheDefaults(merged)
  // No .NET SDK telemetry and no first-run steps (logo, the HTTPS development
  // certificate): an indexer makes no network call that it does not need.
  merged.DOTNET_CLI_TELEMETRY_OPTOUT = "1"
  merged.DOTNET_NOLOGO = "1"
  merged.DOTNET_SKIP_FIRST_TIME_EXPERIENCE = "1"
  merged.DOTNET_GENERATE_ASPNET_CERTIFICATE = "false"
  // The checkout sandbox refuses inotify (ADR-079, decision 5): the .NET
  // host does not watch its configuration files.
  merged.DOTNET_hostBuilder__reloadConfigOnChange = "false"
  // No MSBuild server, no reused MSBuild nodes and no shared compiler
  // server: they live on after the indexer exits, and they add to the
  // memory of the next run.
  merged.DOTNET_CLI_USE_MSBUILD_SERVER = "0"
  merged.MSBUILDDISABLENODEREUSE = "1"
  merged.UseSharedCompilation = "false"
  return merged
}
