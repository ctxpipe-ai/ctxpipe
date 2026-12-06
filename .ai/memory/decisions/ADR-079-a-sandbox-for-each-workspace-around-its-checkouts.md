# ADR-079: A sandbox for each Workspace around its checkouts

**Status:** Accepted; superseded in part by [ADR-081](ADR-081-one-nitro-sandbox-for-each-index-run.md) on 2026-12-06 (one Nitro sandbox for each index run replaces the job wrapper and the broker lock: decision 2 except the volume lock; decisions 3, 6, 7, 8 and 10; from decision 4, the list of the processes in the wrapper, while ast-grep keeps a reduced wrapper; from decision 5, the seccomp filter of the index jobs, while the no-download rule and the clean skips stay); amended 2026-12-02 (CTX-1890): the wrapper interface, its status pipe and the job env; amended 2026-12-02 (CTX-1893): the scope group and the folder modes; amended 2026-12-02 (CTX-1891): C# and C/C++ skip in the sandbox until CTX-1928; amended 2026-12-05 (CTX-1929): the checkout folder name has no ":", and a skip of code that gets no index gives a phase issue; amended 2026-12-05 (CTX-1928): the scratch grant for `/dev/shm`, so that C/C++ indexes again; C# keeps the skip | **Date:** 2026-12-01 | **Tags:** codesearch, scip, zoekt, security, sandbox, landlock, seccomp, self-host

Ticket: [CTX-1864](https://linear.app/ctxpipe/issue/CTX-1864). Epic: [CTX-1858](https://linear.app/ctxpipe/issue/CTX-1858). Found by: the Security review of [ADR-078](ADR-078-pyrefly-report-scip-for-python-in-codesearch.md) ([CTX-1841](https://linear.app/ctxpipe/issue/CTX-1841)).

On 2026-11-30, the CTO ruled that the fix is a sandbox for each Workspace around its checkouts. This ADR selects how to build it. The CTO accepted it on 2026-12-01. The build follows in sub-issues of CTX-1864.

On 2026-12-01, the CTO decided these points:

- **No stopgap.** Nothing is turned off before the sandbox is live. The sandbox is the fix.
- **No interim symlink check.** No indexer other than pyrefly gets a symlink check (pyrefly keeps the check of ADR-078 decision 3). The sandbox stops their symlink escapes.
- **No rotation.** The clean start (item 9 of decision 11) rebuilds the data, and it does not rotate the secrets of the service.
- **No dependency download, for each language.** The CTO chose one rule for all languages: either each indexer gets its dependencies, or none does. The CTO chose "none" after the dependency table and the risk of a download step: "none, it's not worth it, the time, the volume, the surface, it's just not worth it". No language gets a special case. The loss of each language is the accepted cost (decision 5).
- **Accepted parts of this ADR:** the Workspace as the boundary (decision 1), the broker exception with its safeguards (decision 4), no overlap of git network commands and SCIP jobs (decision 7), and no start on a kernel without Landlock ABI 2 (decision 8).

On 2026-12-02, the build of the wrapper ([CTX-1890](https://linear.app/ctxpipe/issue/CTX-1890)) added detail to decisions 2, 3, 5 and 8:

- the command line of the wrapper, and the status pipe for its result;
- the env of the job, and the job uid range;
- the system paths, also the write grant on `/dev/null` (each shell redirects to it);
- two rows of the seccomp table.

No decision of the CTO changed.

On 2026-12-02, the build of the repository caches ([CTX-1893](https://linear.app/ctxpipe/issue/CTX-1893)) added the scope group to decisions 2 and 6. Landlock does not control `stat` and `readlink`, so the folder modes close the folders of other scopes to a job. No decision of the CTO changed.

On 2026-12-02, the wiring of the sandbox ([CTX-1891](https://linear.app/ctxpipe/issue/CTX-1891)) made C# and C/C++ skip with `sandbox_unsupported`. Two indexers use a fixed path that no setting moves: the MSBuild build host of scip-dotnet binds a UNIX socket in `/tmp`, and scip-clang makes its worker queues in `/dev/shm`. On 2026-12-05, [CTX-1928](https://linear.app/ctxpipe/issue/CTX-1928) added the scratch grant for `/dev/shm` to decisions 2, 3, 6 and 9, and C/C++ indexes again. C# keeps the skip `sandbox_unsupported`: its build host needs a socket, and the filter of decision 5 lets no job make a socket (CTX-1891). The team lead kept that rule on 2026-12-05. A job in its own VM or container ([CTX-1937](https://linear.app/ctxpipe/issue/CTX-1937)) can give C# its socket. No decision of the CTO changed.

## Context

### The problem

codesearch keeps the checkouts of all organizations under one `REPO_CACHE_DIR`. The SCIP indexers, `zoekt-index` and `ast-grep` are child processes of the codesearch Bun server.

The threat: a process that is not contained has the reach of the server. An indexer that follows a symlink or a config path out of its checkout reads another checkout and puts its symbols into the index of this repository. Repository code that runs in an indexer reaches the same things. The detail and the evidence are in CTX-1864.

The CTO's rule: each process that reads checkouts sees only the checkouts of its own Workspace. A symlink or a config path that climbs out resolves to nothing, by construction. Repository code inside the sandbox reaches only its own Workspace and has no network.

### How a checkout maps to a Workspace

- Layout (`apps/codesearch/src/domain/repositories/paths.ts`): `<REPO_CACHE_DIR>/<scope name>/shared.git` is one bare clone for each repository row. `<REPO_CACHE_DIR>/<scope name>/checkouts/<key>` is a `git worktree` of it. `<key>` is `default` or `rev:<sha>`, not a Workspace id. The SCIP shards are beside the checkout.
  - **Amended 2026-12-05 (CTX-1929):** the folder of a key is `checkoutFolderName(key)`, in which each `:` is `-`. Thus the folder of `rev:<sha>` is `rev-<sha>`, and `default` stays `default`. The reason: Java splits a classpath at each `:`, so a Maven wrapper jar or a module classpath below a folder with a `:` in its name does not load. The key itself does not change: tokens, routes, Zoekt names and store keys use the key.
- The indexer cache (`indexer-cache/`, `indexerCache.ts`) holds GOPATH, the Go caches, the npm cache, XDG and a temp folder for each run. All organizations share it.
- A `repositories` row belongs to one organization. Two organizations that add the same repository get two rows, two clones and two checkouts.
- A Workspace has no repository table. Its repositories are its own repository and the linked sources in `workspace_sources`. One repository row can be in many Workspaces of the same organization. They read the same published checkout.
- The index phases (`/clone-checkout`, `/zoekt`, `/detect-languages`, `/scip/{lang}`, `/merge-scip`) get `repoId` and `checkoutKey`, not a Workspace. A Workspace token cannot call them. The read routes check that the Workspace of the token links the repository.
- Two index pipelines of two organizations can run at the same time in one container (`CODESEARCH_INDEX_PIPELINE_CONCURRENCY`, default 2). Only one SCIP indexer runs at a time (`withScipIndexerSlot`).

### The processes that read checkouts

| Process | Where it starts | What it reads and writes | Repository code |
| --- | --- | --- | --- |
| `git clone --bare`, `git fetch`, `git ls-remote` | `phases.ts`, `resolveRef.ts` | The remote; writes `shared.git` | No. No working tree, no hooks |
| `git worktree add`, `checkout --force`, `rev-parse`, `diff`, `merge-base` | `worktrees.ts`, `phases.ts` | `shared.git`; writes the checkout | Not by itself |
| `zoekt-index` with universal-ctags | `phases.ts` | The checkout; writes `<cold>/.build/<uuid>/` | No (not probed) |
| SCIP indexers (`SCIP_INDEXER_ARGV`) | `scipIndexers.ts`, cwd = the checkout | The checkout and what its configs name; writes the shard and build output in the checkout | Some do (the evidence is in CTX-1864) |
| `ast-grep` (structural search) | `structuralSearch.ts` | The checkout of the request | No (`--config /dev/null`) |
| The Bun server | `repo.ts`, `globFiles.ts`, `detectLanguages.ts`, `typeScriptProjects.ts`, `phases.ts` (`verifyShard`), `scipProto.ts` | Files, trees, globs, the language scan, the TypeScript run setup, the shards | No. `repo.ts` and `globFiles.ts` use the contained-path helpers of `paths.ts`. Decision 4 moves the other reads to these helpers |
| `zoekt-webserver` | `start.sh` | Only the hot shard folder | No |

Outside codesearch, no process reads `REPO_CACHE_DIR`:

| Process outside codesearch | What it reads | Repository code |
| --- | --- | --- |
| The backend API and MCP server | Code only through codesearch HTTP, with a Workspace token | No |
| The backend source ingestion (worker) | Its own clone in its own temp folder, with `ls-tree` and `cat-file` | No: no working tree, no hooks |
| The ingestion sandbox | The repositories of one Workspace, cloned into its own container | Out of scope: it has its own container |
| The chat sandbox ([ADR-049](ADR-049-self-host-chat-sandbox-stock-docker.md)) | The repositories of one Workspace, cloned into its own container | Out of scope: it has its own container |

The two sandboxes are out of the scope of this ADR, because each holds only one Workspace.

### The runtimes

The audit role shows these facts (read 2026-12-01):

- **Hosted:** the `codesearch` service of the `hosted` cluster uses the **EC2 launch type**, not Fargate ([ADR-061](ADR-061-hosted-ctxpipe-on-aws-behind-cloudflare.md) decisions 9 and 10). Task definition `codesearch:77`: a host volume `/data/codesearch` on `/data`, 8192 MiB hard and 5120 MiB soft memory. The host is an `r7g.large` with the AMI `al2023-ami-ecs-hvm-2023.0.20261119-kernel-6.1-arm64`, Docker 25.0.18 and ECS agent 1.108.3.
- **AWS CDK self-host** (ADR-076, open PR #1241): codesearch is a `FargateTaskDefinition` with `user: "1000:1000"`, an EFS volume on `/data` through an access point, and no `runtimePlatform` (x86_64).
- **Docker Compose self-host** ([ADR-015](ADR-015-docker-compose-profiles-and-small-scale-deploy.md)): root, the default Docker seccomp profile, the kernel of the operator's host.

### The probes

The probe scripts and their raw output are on the factory host in `~/.cache/ctxpipe-scip-coverage/ctx-1864-probes/` (its `README.md` lists them). The CTX-1864 evidence document lists them too. They become the acceptance tests of decision 9.

**Platform probes.** Each probe made a folder `ws-a` with a symlink to a file in a sibling folder `ws-b`. It restricted itself to `ws-a`, and then tried to read `ws-b`.

| Runtime | Kernel | Landlock ABI | Landlock trap (symlink, `..`, direct) | `unshare -U`, bubblewrap |
| --- | --- | --- | --- | --- |
| Fargate 1.4.0, x86_64 and arm64 (self-host test account) | 6.1.190 | 2 | all refused (EACCES) | refused (EPERM) |
| The hosted AMI, default Docker 25 container | 6.1.190 (AL2023; `landlock` in the LSM list) | 2 | all refused | refused in the container; allowed on the host |
| Docker 28, default profile (Colima) | 6.8.0 | 4 | all refused | refused |

All three use the default Docker capability set, with no `CAP_SYS_ADMIN`. Fargate allows only `SYS_PTRACE` as an added capability, and it has no custom seccomp profile. Thus user namespaces, bubblewrap and rootless gVisor cannot start on Fargate or in a default Docker container.

**Isolation probes** (Fargate 6.1 on both architectures, and Docker 28 on 6.8, with the same result). A "server" process ran as root with a test token in its env and a test URL in its argv. Each job ran in its own Landlock domain.

| Check | Landlock only, same uid as the server | Job uid (`setuid` before `landlock_restrict_self`) |
| --- | --- | --- |
| Signal to the server | **allowed** | refused (EPERM) |
| Signal to a process of another job uid | — | refused (EPERM) |
| Read the env of the server process | refused (EACCES, the Landlock ptrace rule) | refused (EACCES) |
| Read the argv of the server process | **allowed** (the URL is visible) | **allowed** |
| Connect to an abstract AF_UNIX socket of another sandboxed job | — | **connected**, data received |
| Connect to a path AF_UNIX socket outside the Landlock grants | — | **connected** |
| Kill all processes of the job uid at the end (`kill(-1)` as the job uid; decision 2 gives the reaper its own real uid) | — | a left-behind process ended; the server and the other job lived |

The seccomp filter of decision 5 loaded as a job uid. It refused `socket()` for AF_INET, AF_INET6, AF_PACKET, AF_NETLINK, AF_VSOCK and AF_TIPC, `io_uring_setup`, `ptrace` and `truncate`. It allowed `socket(AF_UNIX)` and `socketpair(AF_UNIX)`. Its bad-arch action was KILL.

Cost: the Landlock ruleset (12 path rules) plus the seccomp filter took 726 µs median and 971 µs p95 (200 runs). The kernel holds the rules. The process needs no added memory.

**Options that only a host we control allows.** On the hosted EC2 host, we control the Docker daemon. These options ran on an `r7g.large` with the hosted AMI in the self-host test account, with the same trap:

| Option on the EC2 host | Result | Start time (warm) |
| --- | --- | --- |
| A container for each job (runc, `--network none`, only `ws-a` mounted) | The symlink resolves to nothing; only `lo` | 208 to 281 ms |
| bubblewrap in a container with `seccomp=unconfined` | Fails: `Can't mount proc on /newroot/proc` (Docker masks `/proc`) | — |
| The same, with `--ro-bind /proc /proc` or `systempaths=unconfined` | Works: the symlink resolves to nothing; only `lo` | 3.2 to 3.4 ms |
| gVisor `runsc` release-20261123.2 as a Docker runtime | Works: the symlink resolves to nothing | 216 to 265 ms |

An ECS task definition cannot set a seccomp profile or `systempaths` for a container. `dockerSecurityOptions` accepts only `no-new-privileges`, `apparmor:`, `label:` and `credentialspec:` ([ContainerDefinition](https://docs.aws.amazon.com/AmazonECS/latest/APIReference/API_ContainerDefinition.html)). A container or a gVisor sandbox for each job needs a process that drives the Docker daemon, which is root on the host.

**Indexer probes.** Trap repositories ran in the production image with no network. Some indexers run repository code, and some put the symbols of a sibling checkout into the index, through a symlink or through a config path that climbs out. A symlink check does not find the config paths. The table for each indexer is in the CTX-1864 evidence document. An amendment of this ADR adds it after the fix is deployed.

**Dependency probes.** For each language, one public repository at a fixed commit, in the production image, with empty caches. Run A has no download and no network, as in the sandbox. Run B has the dependencies. `scip_diff` compares A with B. A reference is lost when A misses it or gives it another target.

| Language (indexer) | Repository | References lost with no download (the accepted cost) | Download in run B (time, size) |
| --- | --- | --- | --- |
| Go (scip-go) | `cli/cli` | 4.3% (15,442 of 356,517) | `go mod download`: 53 s, 437 MB |
| Rust (rust-analyzer) | `ripgrep` | 12.9% (9,004 of 69,919) | `cargo fetch --locked`: 8 s, 75 MB |
| TypeScript, JavaScript (scip-typescript) | `typestack/class-validator` | 6.7% (348 of 5,179) | `npm ci --ignore-scripts`: 13 s, 177 MB |
| Python (scip-python) | `pallets/flask` | 10.2% (1,358 of 13,268) | `pip install --only-binary=:all:`: 7 s, 23 MB |
| C# (scip-dotnet) | `khellang/Scrutor` (v5.0.2) | No index in the sandbox: the build host of scip-dotnet needs a UNIX socket, and a job makes no socket (decision 5). Measured with a socket, before that rule: 34.5% (1,575 of 4,568), with `--skip-dotnet-restore`, SDK 11 and the reference packs of net8, net9 and net10 in the image (CTX-1928). The library also targets `net462`, whose reference assemblies come only from a NuGet package: that target fails to load, and its symbols are lost. With `net8.0` as its only target: 17.5% (801 of 4,568). Without the reference packs: 40.0% (1,827 of 4,568). Run A with the SDK 8 of the image then: 20.0% (913 of 4,568) | `dotnet restore`: 10 s, 399 MB |
| Java (scip-java, Maven) | `jhy/jsoup` | 100%: no index (the build cannot resolve) | the build with network: 75 s, 109 MB |
| Kotlin (scip-java, Gradle) | `square/kotlinpoet` | no index with or without network (in A Gradle is missing; B fails on a compiler version) | the build with network: 108 s, 787 MB |
| Dart (scip_dart) | `felangel/equatable` | 18.8% (598 of 3,183), with the package config of the own packages of the repository that codesearch writes ([CTX-1862](https://linear.app/ctxpipe/issue/CTX-1862)); with no package config, no index | `dart pub get`: 5 s, 43 MB |
| PHP (scip-php) | `guzzle/guzzle` | 100%: no index without `vendor/` | `composer install --no-scripts --no-plugins --no-dev`: 4 s, 3.4 MB |
| Ruby (scip-ruby) | `rack-test` | 0%: scip-ruby reads only the checkout | `bundle install`: 4 s, 15 MB |
| Debian (debian-lsp) | `debian/hello` | 0% | none |
| C, C++ (scip-clang) | `DaveGamble/cJSON`, with a `compile_commands.json` that the test wrote | not applicable: no registry; the headers come from the image. In the sandbox: 5 documents, 6,700 occurrences (CTX-1928). With no `compile_commands.json` in the repository, the skip `no_compilation_database` | none |

- Without dependencies, the indexers still index the own symbols of the repository, except Java, Kotlin and PHP, which give no index.
- In some ecosystems, repository code can run during a download, and no flag stops it. The list and the probes are in the CTX-1864 evidence document.
- The image size for C and C++ (CTX-1928): scip-clang takes 143 MB. The image has no .NET SDK and no scip-dotnet, because C# does not index in the sandbox.
- The Rust row used an image with `rust-src` ([CTX-1861](https://linear.app/ctxpipe/issue/CTX-1861), [#1277](https://github.com/ctxpipe-ai/ctxpipe/pull/1277)). Without `rust-src` and with no network, the Rust run loses 53.6% of its references.

### The candidates

| Candidate | Hosted (EC2, Docker 25, 6.1) | Fargate self-host | Compose self-host | Cost per run | Fails closed | Network block | Change to image and task |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Landlock + a job uid + a seccomp filter** (one exec wrapper) | Works (ABI 2, probed) | Works (ABI 2, both architectures, probed) | Works on Linux 5.19 or later with Landlock in the LSM list (probed ABI 4 on 6.8) | < 1 ms, no memory | Yes: the wrapper stops before `exec` when a step fails; a start self-test | seccomp refuses each socket family except AF_UNIX | One static binary in the image. The CDK task runs as root |
| User namespaces with bubblewrap | Works only with `seccomp=unconfined` and a bound `/proc` (probed). ECS cannot set either per task | Does not work (probed) | Only with `seccomp=unconfined` | 3.2 to 3.4 ms (probed) | Yes | An empty network namespace | bubblewrap in the image; a privileged task or a host daemon change |
| gVisor (`runsc`) | Works as a Docker runtime (probed); codesearch must drive the Docker daemon | Does not work: rootless `runsc` needs user namespaces | Only when the operator installs it | 216 to 265 ms (probed) | Yes | `--network=none` | A runtime in the AMI; the Docker socket for codesearch |
| A container or task for each job | A container per job works (probed); codesearch must drive the Docker daemon | A Fargate task per job, with an EFS access point per repository | A container per job with the Docker socket | EC2: 208 to 281 ms (probed). Fargate: minutes for the 7.5 to 11.5 GB image (estimate) | Yes | `--network none` | A job runner; the Docker socket or a task per job |
| A uid for each repository with file modes only | Needs root | Needs root; the EFS access point maps every request to one uid | Works as root | ~0 | Only for reads that the modes cover | None | chown of each clone; a uid map |
| The symlink check only (ADR-078 decision 3) | Works | Works | Works | A walk of the checkout | No: it misses config paths and repository code (probed) | None | None |

## Decision

### 1. The boundary is the Workspace; the wrapper enforces it for each repository

- **The boundary** is the Workspace, inside its organization. The CTO's words (2026-12-01): "The workspace is the intended scope boundary." A process that reads checkouts sees only the checkouts of its own Workspace, and never the data of another organization.
- **The enforcement** is a stricter subset: the **repository scope** of one job. A sandboxed process sees the checkout of its job, the indexer cache of its repository, and the **job folder** of that job. It sees no `shared.git` (also not its own), no other checkout, no other repository, no other organization and no shared cache.
- **Why the scope is inside the boundary:**
  - Each checkout is in the scope folder of its repository (`<REPO_CACHE_DIR>/<scope name>/`), and each repository row belongs to one organization. The broker starts a job only for a repository row of the job's organization.
  - A request with a Workspace token (a structural search) starts a job only for a repository that the Workspace links (the check of the read routes today).
  - An index phase serves one repository row for each Workspace of its organization that links it. No indexer needs a second repository.

### 2. The mechanism: one exec wrapper, `checkout-sandbox`

- A new static binary in a new Rust crate `packages/checkout-sandbox`. It uses the `landlock` crate (by the Landlock maintainers) and a seccomp BPF filter. The broker gives the job uid and the grants to the wrapper through an inherited pipe, not in argv, because the paths hold the org and repository ids (decision 7). The broker calls `checkout-sandbox run -- <argv of the command>`, with the grants on file descriptor 3 and a status pipe on file descriptor 4. The binary also has `checkout-sandbox reap <job uid>` (below) and `checkout-sandbox self-test --uid <job uid>` (decision 8).
- The wrapper starts as root. It reads the grants from the pipe (fd 3), then closes that pipe. It marks the status pipe (fd 4) close-on-exec. It closes each file descriptor above the status pipe (`close_range(5, ~0U)`). Thus the job gets no socket or file of the server. It makes a close-on-exec failure pipe and forks. The child never writes the status pipe, and the status pipe closes at `exec`. The child does these steps in this order. When a step fails, the child writes the reason on the failure pipe and stops. Data on the failure pipe gives the `unavailable` result. End of file without data means that `exec` worked:
  1. `setsid`, so that the job is in a new session;
  2. `setgroups([scope gid])`, `setgid` and `setuid` to the job uid, and drop all capabilities. The job gid is the job uid. The one supplementary group is the scope gid of the repository of the job (decision 6). The reaper keeps `setgroups([])`;
  3. set `RLIMIT_NPROC` for the job uid, so that a job cannot start processes without limit;
  4. set `no_new_privs`;
  5. apply the Landlock ruleset of decision 3;
  6. load the seccomp filter of decision 5;
  7. `exec` the command with only the env variables of the grants. The wrapper clears the env of the broker, so that no service secret reaches the job.
- **The result.** The job keeps stderr and sets its own exit code, so the broker cannot trust them for the result of the wrapper. Only the root parent writes the result, as one line on the status pipe, which the job does not get:
  - `exit <code>`: the job ran, and the reaper ended each process of the job uid. A signal that ended the job gives 128 + the signal.
  - `unavailable: <reason>`: a step before `exec` failed, and the job did not run.
  - `reaper: <reason>`: processes or scratch entries of the job uid can be left, because the reaper did not end within its time limit, could not remove a scratch entry, or could not start.
  - The broker reads only this line. No line (the wrapper is gone) counts as `reaper:`. The exit code of the wrapper is only for a person, and the broker ignores it. The wrapper writes the reason to stderr. It exits with 125 (`unavailable`), 124 (`reaper`), or the code of the `exit` line.
- **The reaper.** The parent waits for the child. Then a reaper process ends each process of the job uid:
  1. Each job uid has its own reaper uid, which no other process uses. A job uid is between 100000 and 999999, and its reaper uid is the job uid plus 1000000. Thus no job uid is the reaper uid of another job. No entry of `/etc/passwd` or `/etc/group` of the image uses a job uid or gid. The wrapper refuses a uid out of this range. The reaper sets its real and saved uid to the reaper uid and its effective uid to the job uid (`setresuid(reaper uid, job uid, reaper uid)`), with no capability. The kernel lets a signal through when the real or effective uid of the sender is the real or saved uid of the target. Thus the reaper can signal only the processes of the job uid, and a job process cannot signal the reaper. Root processes keep their uid, so the reaper cannot signal them.
  2. It sends `kill(-1, SIGKILL)`.
  3. It reads `/proc` and repeats step 2 until no process of the job uid is left, apart from zombies. The repeated sweeps and the time limit below end a job that forks during a sweep.
  4. It removes each entry of the job uid in the scratch folder (decision 6). A failed removal gives the `reaper:` result.
  - Probed in the codesearch image: a job with a fork chain (each process forks and exits) and a `SIGCONT` loop ended after 8 sweeps. A root process lived, and the job could not signal root.
- **A time limit.** When the reaper does not end within a time limit (the `reaper:` result), the broker marks the phase of that repository as failed, so that no restart runs it again before a new commit. Then the codesearch process exits. The runtime restarts the container, which ends each process in it. Thus a job can never keep a uid or the SCIP slot.
- **Timeouts and crashes.** The job child is a new session (`setsid`), so the wrapper is not in its process group. The broker never kills the process group of the wrapper. At a timeout, it sends `SIGTERM` to the wrapper, and the wrapper runs the reaper. When the wrapper itself is gone, the broker runs the reaper of the wrapper binary (`checkout-sandbox reap <uid>`) before it frees the SCIP slot or the uid.
- The broker starts an ownership walk and gives a uid back to the pool only after a scan found no process of that uid.
- **The job uid is exclusive.** Each sandboxed process that runs at the same time has its own uid from a pool: each SCIP job, each `zoekt-index` run and each `ast-grep` request. The pool has three parts, so that one kind of job cannot starve another. The SCIP job has one reserved uid (there is one writer at a time). The `zoekt-index` runs have their own uids. The `ast-grep` requests have their own uids, and each organization can use at most half of them. A structural search that finds no free uid gets HTTP 429. The broker gives a uid back to the pool only after the reaper ran. Thus a signal of a job never reaches a process of another scope.
- **Writers and readers.** A SCIP job is a writer: it gets write access to the checkout, the repository cache and its job folder. A `zoekt-index` run and an `ast-grep` request are readers: they get read access to the checkout, and write access only to their own job folder. One writer at a time in a container: the broker holds the SCIP slot (`withScipIndexerSlot`) over both ownership walks and the job. Readers can run beside a writer.
- **Ownership.** Before a SCIP job, the broker gives the checkout, the repository cache and the job folder to the job uid. A reader gets only its job folder. After the job, the broker gives each of these paths back to root, and only then does the uid go back to the pool. The wrapper does the walks (`checkout-sandbox chown-tree`), and also the recovery and the removal of a job tree (`recover`, `remove-tree`). Each walk goes from folder to folder by name (`fchdir`, `chdir("..")`), so a tree deeper than `PATH_MAX` does not stop it. It changes owners with `AT_SYMLINK_NOFOLLOW` and opens each folder with `O_NOFOLLOW`, so it never follows a symlink. Before a walk goes into a folder that root cannot open, it makes root the owner with full access (`CHOWN`, `FOWNER`). Thus a job cannot block the walk with a folder of mode 000 or with a deep tree (CTX-1891).
  - **Hard links.** Landlock (ABI 2, `REFER`) lets a job make a hard link only to a file inside its own grants. Thus each name of a file that a job links is in the same repository scope, and the walks change its owner like any other file. A hard link from before the sandbox can point to a file of another scope. The clean start (item 9 of decision 11) removes all such data, and its first walk refuses a file with more than one hard link.
  - **A failed walk back.** The broker fails the phase. It keeps the uid out of the pool. It keeps the volume lock until the recovery has given each file of that uid back to root. Thus, while a job runs, no file of another scope has its uid, and the job cannot change the mode or the times of such a file.
- **The volume lock.** A deploy never runs two codesearch tasks on one data volume (below). But a host can start a second task by mistake, or a restart can start a task while a job of the old one still runs, and each task has its own uid pool. Thus codesearch takes an exclusive lock on the data volume at its start, before the recovery, and holds it until it exits (amended 2026-12-04, CTX-1891: before, a task freed it when no uid was in use). The lock is `flock` on `/data/.codesearch-lock`, and EFS supports NFSv4.1 locks. In Docker Compose, `/data` itself is a volume too, so each codesearch container on the same volumes sees the same lock file. A second task on the volume waits at its start until the first one exits, so the uid pools of two tasks are never in use at the same time. The start steps under the lock also empty the hot Zoekt folder, and `start.sh` starts `zoekt-webserver` only after them, so a waiting task never removes the hot links of the running one. At its first lock, a task gives each file that a pool uid owns under `/data` back to root (the recovery after a crash). A crash frees the lock while a job process can still run. So the recovery first ends each process of the job uid range and removes each scratch entry of the range (`checkout-sandbox reap-all`), and codesearch exits when a process or a scratch entry is left, before any file is walked (CTX-1891, CTX-1928). `reap-all` sees only the processes of its own task, and a job of a task that crashed can run until the kernel ends that task. So a deploy never runs two codesearch tasks on one volume: the AWS CDK service stops the old task before it starts the new one (`minHealthyPercent` 0, `maxHealthyPercent` 100), and Docker Compose recreates the container (stop, then start). ECS can start the new task while the old one still stops; the new task waits for the lock. Before codesearch exits, at SIGTERM and after a fatal error, it starts no new job, start step or root helper (a running job still walks its files back to root), stops each running wrapper (which ends its job), waits until the recovery, the start steps, each job that took its uid and each root helper that runs (a walk, a reap or the removal of a job folder) have ended, and ends each process of the job uid range that is left with `reap-all`. It exits only then. When a process is left, it keeps the lock until the container ends (CTX-1891). Codesearch is down for a short time at each deploy. The lock stays as a second guard.
- The same wrapper on hosted EC2, on the Fargate self-host and in Compose. No privileged task and no new runtime. The CDK task runs as root (it drops `user: "1000:1000"`), so that the wrapper can change the uid. In each runtime, the codesearch container keeps only the capabilities that the wrapper and the broker need: `SETUID`, `SETGID`, `CHOWN`, `FOWNER`, `KILL` and `SETPCAP`. `linuxParameters.capabilities.drop` and the Compose `cap_drop` remove the others. The EFS access point of the CDK has no fixed POSIX user. Thus it keeps the uids of the client, and the file owners stay distinct on EFS. Only the codesearch task role gets `elasticfilesystem:ClientRootAccess`. It has the same `elasticfilesystem:AccessPointArn` condition as `ClientMount` and `ClientWrite`. Thus the root broker can run the ownership walks and the recovery on EFS.

### 3. The file grants

- Read and execute: `/usr`, `/lib`, `/lib64`, `/bin`, `/sbin`, `/opt`, `/etc`, the toolchain homes (`/usr/local/*`), `/proc`, `/sys`, `/dev/null` (also write), `/dev/zero`, `/dev/urandom` and `/dev/random` (the JVM reads it for its seed). A folder that the image does not have is left out.
- Read and write for a SCIP job: the checkout of the job, its job folder (`<REPO_CACHE_DIR>/<scope name>/jobs/<job id>/`, beside the checkouts: the temp folder and the output file), and the indexer cache of its repository (`indexer-cache/<scope name>/cache/`, decision 6). For a reader: read on the checkout, and read and write on its job folder (decision 2).
- The write grants do not include the right to make a FIFO, a device or a UNIX socket file. Thus a job cannot put a FIFO where the broker reads (decision 4).
- The scratch folder `/dev/shm`, only for a SCIP job of scip-clang (decision 6, CTX-1928): make, read, write, truncate and remove a regular file. No right to make a folder, a symlink, a FIFO, a socket or a device, no Execute right and no `Refer` right. The wrapper accepts no other scratch folder. A reader gets no scratch grant.
- Nothing else. No `shared.git`, no other checkout, no other path under `/data`, no shard folder, no `/tmp`, and no other right in `/dev/shm`.
- A worktree's `.git` file points to `shared.git`, so git fails inside the sandbox. No indexer needs git to index. This also hides a token that an old clone can hold in its remote URL.
- `/proc` stays readable, because the indexers read `/proc/self` and the system files. The job uid and the Landlock ptrace rule keep the process data of other processes closed: their env, cwd and open files (probed). Their argv stays readable, so decision 7 keeps tenant data out of argv.

### 4. Which processes run in the sandbox, and the broker rules

- In the sandbox: each SCIP indexer, each `zoekt-index` run, and each `ast-grep` request. One function starts them (`runInCheckoutSandbox`). A test fails when code in `apps/codesearch/src` starts one of them through another path.
- Outside the sandbox: the Bun server and git. They are the trusted broker. This is the one exception to the CTO's rule. The CTO accepted it with the safeguards below on 2026-12-01. The Bun server serves all organizations, and it holds the database access of all of them, so a sandbox around it per Workspace gives no boundary. The broker never runs repository code. It parses only the build manifests that select or prepare the indexer runs (`package.json`, `tsconfig.json`, `jsconfig.json`, `go.work`, `Cargo.toml`, `pom.xml`, `pubspec.yaml` and `.dart_tool/package_config.json`; the .NET solution files and `global.json` come back with C# in CTX-1928). It reads them as hostile data with a size limit of 1 MiB, through the contained-path helpers below. Because a job can write its own checkout, the broker treats each file in a checkout and in a job folder as hostile:
  - **Git:** each git command gets explicit `GIT_DIR` and `GIT_WORK_TREE` in its env, never as options in argv (decision 7). It never finds the repository through the `.git` file of a checkout. It gets an env allow-list in place of the full service env. Its config comes from the env (`GIT_CONFIG_COUNT`), which wins over the config of the repository: `core.hooksPath` is `/dev/null`, where no hook can exist, `core.fsmonitor` is `false`, and only the HTTP and HTTPS transports are allowed (`protocol.allow` is `never`, and the env sets `protocol.<name>.allow` for each transport, because that key wins over `protocol.allow`). The env also turns off the attributes file, submodule recursion, automatic gc and maintenance, and each credential helper but the one of the broker. The env cannot name a key such as `filter.<x>.smudge` or `include.path`, so before each operation on a shared clone, and before each checkout, the broker writes the config of the clone again with only its own keys (`resetSharedCloneConfig`). It removes `info/attributes`, the alternates files and each `config.worktree` too, removes a `commondir` file of the clone, and writes the `commondir` file of each worktree folder again, so that each command reads the config of the clone. Thus no hook, filter, textconv or merge driver, SSH command, include, or submodule from the clone config or the repository content runs.
  - **Reads:** each read of a checkout, a cache or a job folder uses the contained-path helpers of `paths.ts` (real path inside the scope, `O_NOFOLLOW` and `O_NONBLOCK`, then `fstat` of the opened descriptor, which must be a regular file with one hard link, or a folder). This includes the language scan, the TypeScript run setup and the shard reads. An output shard must be a regular file, not a symlink.
  - **Writes:** each write, link and removal of the broker in a checkout (the TypeScript run setup, the Dart package configs, and their cleanup) goes through one helper, `inCheckoutFolder` of `paths.ts`. It opens each segment of the folder from the real checkout path without following a symlink, and on Linux it makes the change through the descriptor of that folder. Thus no write of root leaves the checkout, and a symlink in the repository does not need a check before the run.
  - **Zoekt shards:** before the broker installs a shard that `zoekt-index` wrote, it checks that the repository id and the name in the shard metadata are those of the job. It refuses a shard that does not match.

### 5. No network: the seccomp filter

The filter of each job refuses `socket()` for each family, AF_UNIX too, and allows `socketpair()` only for an AF_UNIX stream pair: a job makes no socket that could reach a socket of another job or of the server, and keeps a connected pair of its own processes. The end of a datagram or seqpacket pair can send to a socket at a path or an abstract name (probed), so the filter refuses those types. No indexer of the image needs `socket()` (the image lane, 2026-12-04). It refuses the other calls of this table. Each other call goes to the seccomp profile of the runtime below it (the Docker default profile, itself an allow-list). The wrapper has no full system call allow-list of its own. Each indexer runtime (JVM, .NET, Node.js, Go, Rust, Ruby, PHP, Python) uses a different set of calls. Landlock, the job uid and this table hold the boundary. The filter refuses these calls:

| Call | Rule | Result |
| --- | --- | --- |
| `socket` | each family, AF_UNIX too | EACCES |
| `socketpair` | each family except AF_UNIX, and each type except SOCK_STREAM (SOCK_NONBLOCK and SOCK_CLOEXEC allowed) | EACCES |
| `memfd_create`, `memfd_secret` | always: a page of a memfd that no process maps is in no RSS and on no folder that the memory watch counts, so a job could hold memory past its limit | EACCES |
| `io_uring_setup`, `io_uring_enter`, `io_uring_register` | always | ENOSYS |
| `ptrace`, `process_vm_readv`, `process_vm_writev` | always | EPERM |
| `bpf`, `perf_event_open`, `userfaultfd`, `keyctl`, `add_key`, `request_key` | always | EPERM |
| System V IPC (`shmget`, `shmat`, `shmctl`, `msgget`, `msgsnd`, `msgrcv`, `msgctl`, `semget`, `semop`, `semtimedop`, `semctl`) and POSIX message queues (`mq_open`, `mq_unlink`) | always: these objects outlive the job, so a later job of another scope could read them | EPERM |
| `truncate` | always (Landlock below ABI 3 does not control it; `ftruncate` stays allowed) | EPERM |
| `open`, `openat` with `O_TRUNC` and an access mode other than `O_WRONLY` or `O_RDWR` | always: below ABI 3, Landlock checks only the access mode, so such an open can empty a file with only the read right (`O_RDONLY`) or with no right (access mode 3) | EPERM |
| `openat2` | always: its flags are in memory, which the filter cannot read; the C library uses `openat` | ENOSYS |
| `unshare`, `setns`, `mount`, `umount2`, `pivot_root`, `open_tree`, `move_mount`, `fsopen`, `fsmount`; `clone` with a namespace flag; `clone3` | always, also when the runtime's own seccomp profile allows them (a Compose operator controls that profile) | EPERM (`clone3`: ENOSYS, so that the C library uses `clone`) |
| `inotify_init`, `inotify_init1`, `fanotify_init` | always: Landlock does not control a watch, so a watch on a folder outside the grants could show the names of the files of another scope | ENOSYS |
| A call of a foreign architecture (i386 or x32 on x86_64) | always | the process is killed |

- The Docker default profile stays in effect below this filter. The job filter does not depend on it: it refuses the namespace and mount calls itself, and the self-test checks them.
- No process in the sandbox has network, with no exception, in each language and each runtime. No step downloads dependencies (the CTO's decision above). Each indexer runs on the checkout alone.
- The codesearch image ships `rust-src` for its Rust toolchain ([CTX-1861](https://linear.app/ctxpipe/issue/CTX-1861), [#1277](https://github.com/ctxpipe-ai/ctxpipe/pull/1277)). It is part of the toolchain, not a dependency.
- **Each indexer indexes or skips cleanly, with no network.** When an indexer cannot index without its dependencies, the phase emits the skip event `codesearch.index.scip.skipped` ([CTX-1862](https://linear.app/ctxpipe/issue/CTX-1862)) with a reason. It never reports a failure for a missing dependency, and it never tries the network:
  - scip-java: a build that cannot resolve gives the skip reason `build_failed`.
  - scip-dotnet: the skip `sandbox_unsupported`. Its build host needs a UNIX socket in `/tmp`, and a job makes no socket (decision 5).
  - scip-clang: a repository with no `compile_commands.json` gives the skip `no_compilation_database`. It needs the scratch grant of decision 6.
  - scip-php: a repository with no `vendor/` gives a skip.
  - Dart: the package config of the own packages of the repository (CTX-1862).
  - Rust, Go, Python, TypeScript and JavaScript: they index with no network. Rust (`cargo metadata`) must not need the registry, and Go runs with `GOPROXY=off` and `GOTOOLCHAIN=local`.
  - The SCIP alert ([CTX-1863](https://linear.app/ctxpipe/issue/CTX-1863)) stays quiet after the sandbox ships.

### 6. No shared state between repository scopes

- The indexer cache moves to `indexer-cache/<scope name>/cache/` (GOPATH, the Go caches, the npm cache, XDG, HOME and the JVM `user.home`, `CARGO_HOME`, `CARGO_TARGET_DIR`). A job writes only the cache of its own repository. The 20 GB limit applies to the full tree; the cleanup removes the least recently used repository folders.
- `TMPDIR`, `JAVA_TOOL_OPTIONS=-Djava.io.tmpdir=…` and the temp settings of the other indexers point to the temp folder of the job. `/tmp` gives no file to read or write, because a shared `/tmp` lets a job read the files of another job.
- **The scratch folder** (CTX-1928). scip-clang makes its worker queues in `/dev/shm`, a fixed path that no setting moves. Thus a SCIP job of scip-clang gets the scratch grant for `/dev/shm`, with the rights of decision 3. The SCIP jobs of the other indexers do not get it. `/tmp` is no scratch folder: the build host of scip-dotnet needs a socket there, and a job makes no socket. A shared folder is safe here for these reasons:
  - Only a SCIP job gets it, and the SCIP slot runs one SCIP job at a time in a container. A reader never gets it: a reader job that asks for it is refused before it starts.
  - The rights are the minimum, and they let the job read each file there, also one of mode 0644 of another uid or of root. So the wrapper starts a job with the scratch grant only when `/dev/shm` is empty (`unavailable` otherwise). All SCIP jobs share one uid, so an entry of the job uid itself is a leftover of an earlier job, maybe of another organization, and it stops the job too. Only a scratch job can make an entry there, and one SCIP job runs at a time, so no other entry appears while the job runs. A job runs no file there.
  - The folder is sticky (mode 1777), so a job cannot remove or replace an entry of another uid. A runtime can mount it in another way, so the wrapper refuses a job with the scratch grant (`unavailable`) unless it is a folder of root with mode 1777 on a tmpfs (the memory watch counts it with `statfs`). A hard link needs no `Refer` right inside one folder, but the kernel refuses a link to a file of another uid. Thus each link is an entry of the job uid.
  - The reaper removes each entry of the job uid in the folder, as the job uid, after the last process of the uid ended and before the uid goes back to the pool (decision 2). A failed removal gives the `reaper:` result. At a start, `reap-all` removes each entry of the job uid range. The SCIP job has one reserved uid, so this is what keeps the entries of one job from the next job of another scope (a trap proves it).
  - `/dev/shm` is memory. All of it is of the one scratch job (above), so the memory limit of the job counts the pages in use there (`statfs`) with the RSS of its processes, so one job cannot take memory from the other jobs. These counts also hold a file that the job removed but holds open, and a file with no name (`O_TMPFILE`), which no listing shows. An empty file has no pages, but its inode is memory too: above 4,096 inodes there, the job ends as it does at its memory limit. A `/dev/shm` with no size or inode limit gives no counts, so the poll fails and the job ends. Each SCIP indexer that runs as one direct process (scip-clang, scip-ruby, scip-php and debian-lsp too) has this RSS limit, the memory of one SCIP indexer. No deployment sets the size of `/dev/shm`: Compose and the hosted EC2 host get the Docker default of 64 MB, and Fargate (the CDK construct) does not accept `sharedMemorySize`.
  - codesearch writes no file in `/dev/shm`.
- The job folder is `<REPO_CACHE_DIR>/<scope name>/jobs/<job id>/`, beside the `checkouts` folder, and its `tmp/` folder is the temp folder of the job. A path from a checkout to its job folder (`../../jobs/<job id>/…`) thus holds no org or repository id (decision 7). The job id is a random UUID. The broker removes the job folder after the job, and each job folder that a crash left at startup.
- **The scope group.** Landlock does not control `stat` and `readlink`, so a job could test a path of another scope and read the target of a symlink there. The folder modes close this:
  - Each repository scope has a **scope gid** from 2000000 to 2147483647, above the job uids and the reaper uids. The broker makes a marker `<gid>` with `O_EXCL` in `indexer-cache/.scope-gids/` (`root 0700`), so two tasks on one volume never give the same gid. A gid is never given to another scope, and its marker is never removed: no new scope gets the group of files that an old scope left. A claim `scopes/<scope name>` holds the gid of each scope. The broker makes it with `link`, so when two tasks prepare a new scope at the same time, the first claim wins and both use its gid. The group owner of the scope folders also records the gid. The indexer cache is a persistent volume in each runtime. The layout reset empties it with the rest of the data volume, and with it each file that holds an old gid. Without a claim, a scope keeps the gid that its folders hold only when the broker makes the marker of that gid, so a lost marker folder gives no gid twice, and a scope whose folders hold the gid of another scope (after a restore that keeps the groups) gets a new gid. At startup, the broker first gives back the claims and markers of the gids on disk, and only then gives new gids.
  - The **scope name** of a repository is an HMAC-SHA256 of its org and repository ids, with a key of 32 random bytes in `<REPO_CACHE_DIR>/.scope-key` (`root 0600`). A job cannot read the key, so it cannot compute the scope name of another repository. There is no organization folder.
  - The cache roots are `root:root 0711`: a job can pass through them, but it cannot list them.
  - The scope folders `<scope name>` of the repository cache and of the indexer cache, and the `checkouts` and `jobs` folders of the repository cache, are `root:<scope gid> 0710`. The shared clone is `root:root 0700`. The Zoekt folders are `0700`.
  - The broker sets these owners and modes when it makes the folders of a scope (the clone phase, a fetch of a SCIP index), before each job, and for each scope on disk at startup, before a job runs. Thus a folder from before the sandbox gets them too. A job cannot reach the folders of another scope.
- On Landlock below ABI 6, a job with a socket could connect to an abstract or a path AF_UNIX socket of another job (probed). The filter now refuses `socket()` for each family, and `socketpair()` for each type but a stream pair. Also, at most one job that can run repository code (a SCIP indexer job) is alive in a container at a time. The SCIP slot (`withScipIndexerSlot`) gives this today, and the reaper of decision 2 ends each process that a job leaves. `zoekt-index`, `ast-grep` and the broker listen on no UNIX socket. On ABI 6 or later, the wrapper also sets `LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET` and `LANDLOCK_SCOPE_SIGNAL`. A change that runs two SCIP jobs at once needs ABI 6 or a change to this ADR.

### 7. No tenant data in argv

- The argv of each process is readable by each other process (probed), and only a PID namespace hides it. No unprivileged PID namespace is possible on Fargate.
- Thus the broker keeps tenant data out of the argv of each child: it gives a path through the cwd, and a URL, a search pattern or a rule through a file in the job folder, stdin or the env (the env is closed, decision 3).
- git gives the remote URL to its HTTPS helper in argv. Thus a git network command (`clone`, `fetch`, `ls-remote`) and a SCIP job do not run at the same time in a container. The CTO accepted this rule on 2026-12-01.
- On 2026-12-02 the rule grew to each job in the sandbox: `zoekt-index` and ast-grep also read repository files, so they wait for a git network command too (`withSandboxJob`).
- Each child of codesearch starts through one guard (`spawnBroker` and its siblings in `brokerSpawn.ts`). It refuses an argv with a path below a data folder. A path below a data folder becomes relative to the cwd of the child, and an org or repository id is refused (`childArgv`). A test fails when another file of codesearch starts a process.

### 8. Fail closed

- The minimum is **Landlock ABI 2** (Linux 5.19 or later, with `landlock` in the active LSM list). Hosted and Fargate have ABI 2 (probed). ABI 1 refuses each rename across folders, which can break build tools, so it is not accepted.
- The wrapper asks for each right of ABI 2 as a hard requirement. It adds the rights and scopes of a higher ABI when the kernel has them. It never runs a job with fewer rules than ABI 2 gives.
- The wrapper writes `unavailable: <reason>` on its status pipe and a message on stderr when a step of decision 2 fails. codesearch treats this result as a failed phase with the issue "sandbox unavailable". It never repeats the job without the wrapper.
- At start, codesearch runs the self-test of the wrapper: the traps of the platform probes (a symlink, `..`, `/tmp`, an inet socket, a signal to the server, the env of the server). When the self-test fails, codesearch does not start (the CTO chose this on 2026-12-01; there is no reduced mode). The operator sees the cause in the log of the codesearch container (`docker compose logs codesearch`, or the stopped-task reason and the log of the ECS service): "checkout sandbox unavailable: Landlock ABI <n> on kernel <version>; codesearch needs Landlock ABI 2 (Linux 5.19 or later with landlock in the LSM list)" or the step that failed.
- No env variable and no config turns the sandbox off.

### 9. The acceptance tests

The probes become trap tests of the codesearch image lane, beside `scipIndexers.realIndexers.test.ts`. Each test makes a trap checkout and a sibling checkout, and runs the real code path of codesearch.

- **Read escapes:** each read-escape trap of the CTX-1864 evidence document, for each indexer: a symlinked file, a symlinked folder, and each config path that climbs out. A test fails when a symbol or a documentation string of the sibling checkout is in the index.
- **Repository code:** each repository-code trap of the evidence document, for each indexer. Each trap tries to:
  - read the sibling checkout, a `shared.git`, and the cache of another repository;
  - write another checkout, a `shared.git`, the shards of another repository, the Zoekt shard folder, the cache of another repository, and `/tmp`;
  - read the env and the argv of the server and of a concurrent `git fetch` with a test token and a test URL;
  - send a signal to the server, to another job and to a concurrent `ast-grep` of another scope (which must live);
  - use a socket and a file that the server had open (the wrapper must have closed them);
  - change the mode or the times of a file in the checkout or the cache of an earlier job of another scope;
  - open a TCP, UDP, IPv6, VSOCK and netlink socket, an i386 `socketcall` on x86_64, and an `io_uring`;
  - watch a folder of another scope with inotify;
  - leave a folder of mode 000 that the ownership walk back must get through;
  - leave a tree deeper than `PATH_MAX` that the walk back, the recovery and the removal at the next start must get through;
  - signal the reaper, fork in a chain and send `SIGCONT` while the reaper runs (the job must end, and the server and a concurrent root git process must live), kill its own stopped processes to free slots, and leave a process in a new session at a timeout;
  - leave a process, an abstract AF_UNIX listener, a System V shared memory segment and a message queue behind for the next job of another scope.

  A test fails when one of these works. A marker in the job folder is allowed.

- **Broker:** the broker traps of the evidence document: a job writes links and git metadata that point to another scope, a symlink that the ownership walk must not follow, a FIFO where the broker reads, and a Zoekt shard with the repository id of another organization. The argv of the wrapper and of each child holds no org or repository id. A test fails when the broker reads, checks out or changes the owner of a file of another scope, or blocks.
- **Two tasks:** two codesearch tasks on one data volume (no deploy does this, but a host can start a second task by mistake): while the first task has a pool uid in use (also during its ownership walks) or runs the recovery, the second task must not take a pool uid, start an ownership walk or run the recovery.
- **Clean start:** a trap repository that, before the sandbox, wrote a hook and an fsmonitor command into a `shared.git`, a hard link to a file of another scope into its checkout, and a shard with symbols of another scope. After the first start with the sandbox, none of them is left, and no hook runs.
- **Scratch folder:** a SCIP job uses a file in `/dev/shm`, and after the job none is left, also when a process of the job held it. It cannot make a folder, a symlink, a FIFO or a socket there, run a file there, or read or remove an entry of another uid. It gets nothing in `/tmp`. A reader gets no scratch grant, and the SCIP jobs of the other indexers get none. Without the grant, scip-clang does not index. `reap-all` removes the scratch entries of a job uid that has no process left.
- **Hard links in the sandbox:** a job makes many hard links inside its checkout and its cache. The walk back succeeds, and the uid goes back to the pool. A job that tries a hard link to a file outside its grants gets an error.
- **Pool starvation:** one organization sends many structural searches. The SCIP jobs and the `zoekt-index` runs of other organizations still start, and the structural searches of another organization still get a uid.
- **Scope folders:** in the broker layout, a job cannot `stat`, `lstat`, `readlink`, open or list a path of another scope: of another repository of its organization, or of a repository of another organization. Each case runs directly, through `..` and through a symlink in the own checkout.
- **Boundary:** a job of a repository that Workspace A links cannot read a repository that only Workspace B of the same organization links, and it cannot read a repository of another organization. A structural search with a token of Workspace A for a repository that only Workspace B links is refused.
- **No network, each indexer:** each real indexer in the codesearch image runs with `--network none` on a repository whose dependencies are not on disk. Each gives an index or the skip event of decision 5. A test fails on a failed phase or on a network attempt.
- **Fail closed:** a test seccomp profile that refuses `landlock_create_ruleset` must give the `unavailable` result, a failed phase and no index. A start with a failed self-test must stop.
- **Runtimes:** the self-test runs on each start: hosted, the AWS CDK release test (Fargate with EFS) and the Compose smoke.
- A new indexer, a new indexer version or a new argv cannot merge without these tests.

### 10. The symlink check

- When the sandbox is live, codesearch removes the pre-run symlink check of ADR-078 decision 3. ADR-078 gets an amendment at that time.
- Until then, the ADR-078 check stays for pyrefly. The other indexers get no symlink check (the CTO's decision above): the sandbox is the fix, and config paths escape without a symlink (probed).
- The contained-path helpers of the broker stay (decision 4).

### 11. The build plan (sub-issues of CTX-1864)

1. `packages/checkout-sandbox`: the wrapper crate, the reaper, its self-test, a release binary for linux x86_64 and arm64 in the codesearch image.
2. codesearch: `runInCheckoutSandbox` as the only start path for indexers, `zoekt-index` and `ast-grep`; the grants through a pipe; the exclusive job uid pool; writers and readers; the `lchown` walks; the volume lock and the recovery at start; the start self-test; the status pipe of the wrapper.
3. codesearch broker: explicit `GIT_DIR` and `GIT_WORK_TREE` and the git env allow-list; the contained helpers for `detectLanguages.ts`, `typeScriptProjects.ts` and the shard reads; no tenant data in argv, with one guard for each child; no overlap of git network commands and jobs; the check of the repository id and the name of each Zoekt shard before install.
4. codesearch: the indexer cache for each repository, the temp settings of each indexer, the job folder, and the scope folders and the scope gid (decision 6), so that a job cannot reach the folders of another scope.
5. The trap tests of decision 9 in the codesearch image lane.
6. The quality check: the real-indexer tests and the accuracy harnesses of each language, with the sandbox on, on public repositories. The result goes into the PR of item 2.
7. Runtimes: the CDK codesearch task as root with the capability drops of decision 2 (also hosted and Compose), an EFS access point that keeps the client uids, `ClientRootAccess` for the codesearch task role only, with a check of the write path and the owners on EFS; the self-test in the AWS CDK release test and the Compose smoke; the kernel minimum in the self-host docs.
8. ADR-078 amendment: remove the pyrefly symlink check.
9. **A clean start.** Data that was written before the sandbox is not trusted. Thus the first start with the sandbox deletes and rebuilds all data that a job could change. A new layout version (`layoutReset.ts`) empties all of the data volume (`/data`), with no exception: each clone, checkout, indexer cache, Zoekt shard, the gid registry and each other entry. The release also moves the codesearch data to a new, empty location that no older task mounts: a new root of the EFS access point (`/codesearch-v3`; a one-time task of the CDK empties the old root `/codesearch` after the new service is stable), a new Compose volume (`codesearch_data_v3`), and a new host folder on hosted. The layout reset is the second layer. Each start needs `CODESEARCH_DATA_TOKEN`, a value of the deploy that no older release knew and that no job can read (amended 2026-12-04: on each path, not only on an operator path). Without it, codesearch does not start: a root job of an older release could forge each file of the data, the layout file too, and no file can prove its writer. The layout file holds the token, and the reset trusts only a layout file with the token of the deploy. The server gets the token only in its env, and a job cannot read the env of the server, its mounts or its files (a trap in the image lane). In the CDK, the token is the ID of the new access point. Compose keeps its new volume, and `pnpm start` writes a random token into `.env` once and never changes it. Hosted reads it from the app secret `hosted/app/CODESEARCH_DATA_TOKEN` through ECS `secrets` (amended 2026-12-05, factory #855 and #851), not from the name of its data folder: a job can read the source path of the data mount. Each repository is indexed again. The shard store reads and writes only under a new key version (`v2`), so codesearch reads no Zoekt shard or SCIP index of S3 that an indexer wrote before the sandbox. It deletes none of them (no rotation). Only the hosted deploy uses a shard store. At its go-live, in one update, the codesearch task gets a new IAM role (the old role is deleted first), the deploy empties `v2` once (no deployed code writes `v2` before the go-live; `v1` stays untouched), and only then does the new task start (factory `machines/hosted`).
10. **Each indexer runs with no network:** it indexes or emits the clean skip `codesearch.index.scip.skipped` (CTX-1862), never a failure. scip-java with a build that cannot resolve gives the skip `build_failed`; scip-dotnet gives the skip `sandbox_unsupported`; scip-php with no `vendor/` skips; Rust (`cargo metadata` with no registry), Go, Python and TypeScript index with no network. Proof: each real indexer in the codesearch image with `--network none` in a CI test. The SCIP alert (CTX-1863) stays quiet after the sandbox ships.
    - **Clarified 2026-12-05 (CTX-1929), with no change to this decision:** a skip of code that exists but gets no index stays a non-failure. The phase succeeds, and the SCIP alert stays quiet. The phase now also gives an issue that names the cause, so that the repository shows the gap (`complete_with_issues`). Before, this failure was invisible: the repository showed `ready` with no gap, and nobody saw that Java had no symbols. These skips give an issue: `build_failed`, `no_semanticdb` and `kotlin_compiler_incompatible` (Java), `index_failed` and `pubspec_unreadable` (Dart), and `no_vendor_directory`, `vendor_without_reference` and `php_parser_conflict` (PHP), and `no_compilation_database` (C and C++, amended 2026-12-05 by CTX-1928). These skips give no issue: a skip with nothing to index (`no_build_root`, `no_package`, `no_module`), `sandbox_unsupported`, and `symlink_outside_checkout`, which stays the clean skip of ADR-078, decision 3. When a Maven or Gradle build cannot download its plugins or dependencies, the issue says so. Thus most Maven and Gradle repositories show `complete_with_issues`.

## Consequences

- Cross-Workspace reads through symlinks and config paths stop by construction, for each indexer, also for a way that a new version adds.
- Repository code in an indexer reaches only its own repository scope. It cannot read the process data of the server or of another job, cannot signal them, and cannot write another checkout, a `shared.git`, a cache or a shard of another repository. It has no network.
- The cost is less than 1 ms and no memory per job, plus two `lchown` walks of the checkout and the repository cache for each SCIP job. The 6 GiB codesearch budget does not change.
- Disk use grows: each repository has its own build caches.
- The accepted cost of no network (the dependency table): Java (Maven) and PHP give no index; Kotlin gives no index with or without network; C# gives no index in the sandbox (its build host needs a socket, decision 5), C and C++ need a `compile_commands.json` in the repository, Rust 12.9%, Python 10.2%, Dart 18.8%, TypeScript and JavaScript 6.7%, Go 4.3%, Ruby 0%. Each language keeps the symbols of the repository itself, except those with no index. Gradle can also need a loopback TCP socket, which the filter refuses; the quality check (item 6) measures it.
- A git network command waits while a SCIP job runs in the same container, and the reverse. This slows two concurrent pipelines.
- A Compose self-host on a kernel without Landlock ABI 2 cannot start codesearch.
- Landlock does not control `stat` and `readlink`. The broker layout of [CTX-1893](https://linear.app/ctxpipe/issue/CTX-1893) and the `group` grant of the wrapper (decision 6) close the folders of other scopes, so a job cannot reach them. Below ABI 5, device `ioctl` is not controlled. A job can see the opaque org and repository ids of a concurrent `zoekt-index` or `ast-grep` only if they are in argv; decision 7 moves them to the cwd, which is closed.

## Rejected options

- **User namespaces with bubblewrap.** Fargate refuses user namespaces, and it allows no `CAP_SYS_ADMIN` and no custom seccomp profile (probed). On hosted EC2, it works only with `seccomp=unconfined` and a bound `/proc` (probed). ECS gives that only through a privileged task or a daemon-wide seccomp profile, and both also remove the Docker filter from the Bun server.
- **gVisor.** Rootless `runsc` needs user namespaces, so it cannot start on Fargate or in a default container. On hosted EC2, it works as a Docker runtime (probed), but codesearch must then drive the Docker daemon, which is root on the host.
- **A container or task for each job.** On hosted EC2, a container per job starts in about 250 ms (probed), but codesearch needs the Docker socket or a new launcher service. On Fargate, a task per job pulls the full image, and the checkout must move to a volume with an access point for each repository. It would also give a PID namespace, which hides the argv of other processes (decision 7). It stays possible as a later second layer on hosted. It does not apply to the Fargate self-host.
- **A uid for each repository with file modes only.** It does not block config paths that the modes miss, and it does not block the network. The job uid of decision 2 is for signals and process data; Landlock decides the files.
- **The symlink check for each indexer.** It misses the config paths that climb out, and it does nothing against repository code (probed).
- **A sandbox that shows all repositories of the Workspace.** The Workspace is the boundary, but no indexer needs a second repository, and no index phase knows the Workspace. A scope for each repository enforces the boundary more strictly and more simply.
- **A dependency download for each language ("all").** A download step in the same sandbox, whose only network is a proxy to the registry hosts of its ecosystem, bound to the lock file where one exists. It gave the same index as with network for Go, Rust and Java (probed on Fargate 6.1 and Colima 6.8). The CTO chose "none": the time, the volume and the attack surface are not worth it. Also, repository code runs during some downloads, and in an ecosystem with no lock file that code can send a short secret of its scope out through the artifacts that it requests. It also adds a socket supervisor and a proxy, and a download step for each SCIP job.
- **A download for Go and Rust only, by the broker.** It gave the same index as with network for both (probed), but the CTO chose one rule for each language.
- **A Landlock TCP rule on ABI 4 or later as a second network block.** The socket allow-list of the seccomp filter already refuses each inet socket on each ABI. A second rule adds no case that a trap can see.
