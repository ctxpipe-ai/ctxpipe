# ADR-079: A sandbox for each Workspace around its checkouts

**Status:** Proposed | **Date:** 2026-12-01 | **Tags:** codesearch, scip, zoekt, security, sandbox, landlock, seccomp, self-host

Ticket: [CTX-1864](https://linear.app/ctxpipe/issue/CTX-1864). Epic: [CTX-1858](https://linear.app/ctxpipe/issue/CTX-1858). Found by: the Security review of [ADR-078](ADR-078-pyrefly-report-scip-for-python-in-codesearch.md) ([CTX-1841](https://linear.app/ctxpipe/issue/CTX-1841)).

On 2026-11-30, the CTO ruled that the fix is a sandbox for each Workspace around its checkouts. This ADR selects how to build it. No build starts before the CTO accepts it.

On 2026-12-01, the CTO decided these points:

- **No stopgap.** Nothing is turned off before the sandbox is live. The sandbox is the fix.
- **No interim symlink check.** No indexer other than pyrefly gets a symlink check (pyrefly keeps the check of ADR-078 decision 3). The sandbox stops their symlink escapes.
- **No rotation.** The clean start (item 9 of decision 11) rebuilds the data, and it does not rotate the secrets of the service.
- **One rule for dependencies in all languages.** Either each indexer gets its dependencies, or none does. No language gets a special case. A download, if any, runs inside the sandbox. The choice between "all" and "none" is open (decision 5).
- **Accepted parts of this ADR:** the Workspace as the boundary (decision 1), the broker exception with its safeguards (decision 4), no overlap of git network commands and SCIP jobs (decision 7), and no start on a kernel without Landlock ABI 2 (decision 8).

## Context

### The problem

codesearch keeps the checkouts of all organizations under one `REPO_CACHE_DIR`. The SCIP indexers, `zoekt-index` and `ast-grep` are child processes of the codesearch Bun server.

The threat: a process that is not contained has the reach of the server. An indexer that follows a symlink or a config path out of its checkout reads another checkout and puts its symbols into the index of this repository. Repository code that runs in an indexer reaches the same things. The detail and the evidence are in CTX-1864.

The CTO's rule: each process that reads checkouts sees only the checkouts of its own Workspace. A symlink or a config path that climbs out resolves to nothing, by construction. Repository code inside the sandbox reaches only its own Workspace and has no network.

### How a checkout maps to a Workspace

- Layout (`apps/codesearch/src/domain/repositories/paths.ts`): `<REPO_CACHE_DIR>/<orgId>/<repoId>/shared.git` is one bare clone for each repository row. `<REPO_CACHE_DIR>/<orgId>/<repoId>/checkouts/<key>` is a `git worktree` of it. `<key>` is `default` or `rev:<sha>`, not a Workspace id. The SCIP shards are beside the checkout.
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

Outside codesearch, no process reads `REPO_CACHE_DIR`. The backend reads code through codesearch HTTP with Workspace tokens. The backend source ingestion clones into its own temp folders and reads with `ls-tree` and `cat-file`. The ingestion sandbox and the chat sandbox ([ADR-049](ADR-049-self-host-chat-sandbox-stock-docker.md)) clone the repositories of one Workspace into their own container. They are out of the scope of this ADR.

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
| Kill all processes of the job uid at the end (`kill(-1)` as the job uid) | — | a left-behind process ended; the server and the other job lived |

The seccomp allow-list filter of decision 5 loaded as a job uid. It refused `socket()` for AF_INET, AF_INET6, AF_PACKET, AF_NETLINK, AF_VSOCK and AF_TIPC, `io_uring_setup`, `ptrace` and `truncate`. It allowed `socket(AF_UNIX)` and `socketpair(AF_UNIX)`. Its bad-arch action was KILL.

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

**Dependency probes.** For each language, one public repository at a fixed commit, in the production image, with empty caches. Run A has no download and no network. Run B has the download. `scip_diff` compares A with B. A reference is lost when A misses it or gives it another target.

| Language (indexer) | Repository | References lost with no download | Download step (command, time, size) | Registry hosts | Cost of the download step |
| --- | --- | --- | --- | --- | --- |
| Go (scip-go) | `cli/cli` | 4.3% (15,442 of 356,517) | `go mod download`, `GOTOOLCHAIN=local`: 53 s, 437 MB | `proxy.golang.org`, `sum.golang.org` | index 24 s → 115 s; 437 MB of cache |
| Rust (rust-analyzer) | `ripgrep` | 12.9% (9,004 of 69,919) | `cargo fetch --locked`, cwd outside the checkout: 8 s, 75 MB | `index.crates.io`, `static.crates.io` | 75 MB |
| TypeScript, JavaScript (scip-typescript) | `typestack/class-validator` | 6.7% (348 of 5,179) | `npm ci --ignore-scripts`: 13 s, 177 MB. Not probed: `pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile` (no repository code); yarn with `YARN_IGNORE_PATH=1` (yarn 2 or later still runs the plugins of the repository) | `registry.npmjs.org`, `registry.yarnpkg.com` | 177 MB; the image has no pnpm or yarn |
| Python (scip-python) | `pallets/flask` | 10.2% (1,358 of 13,268) | `pip install --only-binary=:all: --target` of the dependencies in `pyproject.toml`: 7 s, 23 MB | `pypi.org`, `files.pythonhosted.org` | 23 MB |
| C# (scip-dotnet) | `khellang/Scrutor` (v5.0.2) | 20.0% (913 of 4,568) | `dotnet restore`, then the index with `--skip-dotnet-restore`: 10 s, 399 MB | `api.nuget.org` | 399 MB (431 MB when the indexer restores by itself) |
| Java (scip-java, Maven) | `jhy/jsoup` | 100%: no index | a pass with the egress proxy: 70 s, 110 MB. Then the offline index step gives the same index as with open network (probed) | `repo.maven.apache.org` | 70 s and 110 MB more per job without a cache |
| Kotlin (scip-java, Gradle) | `square/kotlinpoet` | no index in A or B: in A Gradle is missing; B fails on a compiler version | not proven (decision 5) | `services.gradle.org`, `plugins.gradle.org`, `repo.maven.apache.org` | 787 MB with open network |
| Dart (scip_dart) | `felangel/equatable` | 100%: no index without a package config. With a minimal package config and no download: 18.8% | `dart pub get`: 5 s, 43 MB | `pub.dev` | 43 MB |
| PHP (scip-php) | `guzzle/guzzle` | 100%: no index without `vendor/` | `composer install --no-scripts --no-plugins --no-dev`: 4 s, 3.4 MB | `repo.packagist.org`, `codeload.github.com` | 3.4 MB; the image needs the zip extension |
| Ruby (scip-ruby) | `rack-test` | 0%: scip-ruby reads only the checkout | none needed | none | none |
| Debian (debian-lsp) | `debian/hello` | 0% | none needed | none | none |
| C, C++ (scip-clang) | none | not applicable: no registry; the indexer needs a `compile_commands.json` from the repository | none | none | none |

- Without dependencies, the indexers still index the own symbols of the repository, except Java, Kotlin, Dart and PHP, which give no index.
- In some ecosystems, repository code can run during a download, and no flag stops it. The list and the probes are in the CTX-1864 evidence document.
- The Rust row used an image with `rust-src`, as both options have it (decision 5). Without `rust-src` and with no network, the Rust run loses 53.6% of its references.

**Egress probe** (the download step of decision 5, on Colima kernel 6.8 and on Fargate 1.4.0 kernel 6.1.190, arm64 and x86_64). A static supervisor ran a job as uid 65534 under a seccomp filter that swaps each inet stream socket for an AF_UNIX socket to a `CONNECT` proxy with a host allow-list:

- An allowed registry host worked through the proxy: npm, `go mod download`, `pip download` and Python HTTPS.
- A host outside the list got 403 from the proxy.
- A direct connect to the task credentials address and to the instance metadata address reached only the proxy, which refused it. Without the filter, the same task reached the credentials endpoint.
- A name lookup without the proxy failed (no DNS). A UDP and a raw socket were refused.
- A socket made in one thread and connected in another worked.
- Java (`jhy/jsoup`, Maven): the indexer ran through the proxy with the Java proxy properties and a Maven settings file; Maven Central was the only host it needed, apart from the Javadoc links. A second run with no network on that cache gave the same index as a run with open network (`scip_diff`: 100%).
- The proxy of the probe forwarded TLS without reading it. Ending TLS with a step certificate authority (decision 5) is not probed yet.

### The candidates

| Candidate | Hosted (EC2, Docker 25, 6.1) | Fargate self-host | Compose self-host | Cost per run | Fails closed | Network block | Change to image and task |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Landlock + a job uid + a seccomp allow-list** (one exec wrapper) | Works (ABI 2, probed) | Works (ABI 2, both architectures, probed) | Works on Linux 5.19 or later with Landlock in the LSM list (probed ABI 4 on 6.8) | < 1 ms, no memory | Yes: the wrapper stops before `exec` when a step fails; a start self-test | seccomp refuses each socket family except AF_UNIX | One static binary in the image. The CDK task runs as root |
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
  - Each checkout is in the folder of its organization (`<REPO_CACHE_DIR>/<orgId>/<repoId>/`), and each repository row belongs to one organization. The broker starts a job only for a repository row of the job's organization.
  - A request with a Workspace token (a structural search) starts a job only for a repository that the Workspace links (the check of the read routes today).
  - An index phase serves one repository row for each Workspace of its organization that links it. No indexer needs a second repository.

### 2. The mechanism: one exec wrapper, `checkout-sandbox`

- A new static binary in a new Rust crate `packages/checkout-sandbox`. It uses the `landlock` crate (by the Landlock maintainers) and a seccomp BPF filter. The broker gives the job uid and the grants to the wrapper through an inherited pipe, not in argv, because the paths hold the org and repository ids (decision 7). The argv of the wrapper is only `checkout-sandbox -- <argv of the command>`.
- The wrapper starts as root. It forks. The child does these steps in this order, and stops with exit code 125 when one fails:
  1. read the grants from the pipe, then close each file descriptor above stdin, stdout and stderr (`close_range(3, ~0U)`), so that the job gets no socket or file of the server;
  2. `setgroups([])`, `setgid` and `setuid` to the job uid, and drop all capabilities;
  3. kill each process of the job uid that an earlier crash left (`kill(-1, SIGKILL)`, now as the job uid, so it reaches no other uid);
  4. set `no_new_privs`;
  5. apply the Landlock ruleset of decision 3;
  6. load the seccomp filter of decision 5;
  7. `exec` the command.
- The parent waits for the child. Then a helper process changes to the job uid and kills each process that the job left (`kill(-1, SIGKILL)` as the job uid). The parent returns the exit code of the child.
- **The job uid is exclusive.** Each sandboxed process that runs at the same time has its own uid from a pool: each SCIP job, each `zoekt-index` run and each `ast-grep` request. A request waits when the pool has no free uid, so the pool size is also the cap of concurrent `ast-grep` requests. The broker gives a uid back to the pool only after the reaper ran. Thus the reaper and a signal of a job never reach a process of another scope.
- **Writers and readers.** A SCIP job is a writer: it gets write access to the checkout, the repository cache and its job folder. A `zoekt-index` run and an `ast-grep` request are readers: they get read access to the checkout, and write access only to their own job folder. One writer at a time in a container: the broker holds the SCIP slot (`withScipIndexerSlot`) over both ownership walks and the job. Readers can run beside a writer.
- **Ownership.** Before a SCIP job, the broker gives the checkout, the repository cache and the job folder to the job uid. A reader gets only its job folder. After the job, the broker gives each of these paths back to root, and only then does the uid go back to the pool. The walks use `lchown` and never follow a symlink. A walk refuses a regular file with more than one hard link and fails the phase, because a hard link can point to a file of another scope. Before the walk back descends into a folder, it gives root full access to that folder (`FOWNER`), so a job cannot block the walk with a folder of mode 000. When a walk back fails, the broker fails the phase, keeps the uid out of the pool, and keeps the volume lock until the recovery has given each file of that uid back to root. Thus, while a job runs, no file of another scope has its uid, and the job cannot change the mode or the times of such a file.
- **The volume lock.** Two codesearch tasks can share one data volume during a rolling deploy, and each has its own uid pool. Thus a task holds an exclusive lock on the data volume (`flock` on `/data/.codesearch-lock`; EFS supports NFSv4.1 locks) while it has a pool uid in use or runs the recovery. A uid is in use from the moment the broker takes it from the pool, before the first ownership walk, until it goes back to the pool after the last walk. The task frees the lock when no uid is in use and the recovery does not run. The uid pools of two tasks are thus never in use at the same time. At its first lock, a task gives each file that a pool uid owns under `/data` back to root (the recovery after a crash).
- The same wrapper on hosted EC2, on the Fargate self-host and in Compose. No privileged task and no new runtime. The CDK task runs as root (it drops `user: "1000:1000"`), so that the wrapper can change the uid. In each runtime, the codesearch container keeps only the capabilities that the wrapper and the broker need (`SETUID`, `SETGID`, `CHOWN`, `FOWNER`, `KILL`, `SETPCAP`); `linuxParameters.capabilities.drop` and the Compose `cap_drop` remove the others. The EFS access point of the CDK keeps the uids of the client (no fixed POSIX user), so that the file owners stay distinct on EFS. Only the codesearch task role gets `elasticfilesystem:ClientRootAccess`, with the same `elasticfilesystem:AccessPointArn` condition as `ClientMount` and `ClientWrite`, so that the root broker can run the ownership walks and the recovery on EFS.

### 3. The file grants

- Read and execute: `/usr`, `/lib`, `/bin`, `/opt`, `/etc`, the toolchain homes (`/usr/local/*`), `/proc`, `/sys`, `/dev/null`, `/dev/zero` and `/dev/urandom`.
- Read and write for a SCIP job: the checkout of the job, its job folder (`indexer-cache/<orgId>/<repoId>/jobs/<job id>/`: the temp folder and the output file), and the indexer cache of its repository (`indexer-cache/<orgId>/<repoId>/cache/`, decision 6). For a reader: read on the checkout, and read and write on its job folder (decision 2).
- The write grants do not include the right to make a FIFO or a device. Only the temp folder of the job may hold a UNIX socket file. Thus a job cannot put a FIFO where the broker reads (decision 4).
- Nothing else. No `shared.git`, no other checkout, no other path under `/data`, no shard folder, no `/tmp`.
- A worktree's `.git` file points to `shared.git`, so git fails inside the sandbox. No indexer needs git to index. This also hides a token that an old clone can hold in its remote URL.
- `/proc` stays readable, because the indexers read `/proc/self` and the system files. The job uid and the Landlock ptrace rule keep the process data of other processes closed: their env, cwd and open files (probed). Their argv stays readable, so decision 7 keeps tenant data out of argv.

### 4. Which processes run in the sandbox, and the broker rules

- In the sandbox: each SCIP indexer, each `zoekt-index` run, and each `ast-grep` request. One function starts them (`runInCheckoutSandbox`). A test fails when code in `apps/codesearch/src` starts one of them through another path.
- Outside the sandbox: the Bun server and git. They are the trusted broker. This is the one exception to the CTO's rule. The CTO accepted it with the safeguards below on 2026-12-01. The Bun server serves all organizations, and it holds the database access of all of them, so a sandbox around it per Workspace gives no boundary. The broker never runs repository code. It parses only these repository files, as hostile data with a size limit:
  - `tsconfig.json`, `jsconfig.json` and `package.json`, for the TypeScript run setup (through the contained-path helpers below);
  - with option "all" of decision 5, the lock file of the commit, for the allow-list of the proxy.

  Because a job can write its own checkout, the broker treats each file in a checkout and in a job folder as hostile:
  - **Git:** each git command gets explicit `GIT_DIR` and `GIT_WORK_TREE` in its env, never as options in argv (decision 7). It never finds the repository through the `.git` file of a checkout. It gets an env allow-list in place of the full service env. Its config comes from the env (`GIT_CONFIG_COUNT`), which wins over the config of the repository: `core.hooksPath` is an empty folder and `core.fsmonitor` is `false`.
  - **Reads:** each read of a checkout, a cache or a job folder uses the contained-path helpers of `paths.ts` (real path inside the scope, `O_NOFOLLOW` and `O_NONBLOCK`, then `fstat` of the opened descriptor, which must be a regular file or a folder). This includes the language scan, the TypeScript run setup and the shard reads. An output shard must be a regular file, not a symlink.
  - **Writes:** the TypeScript run setup writes into the checkout only through the same helpers.
  - **Zoekt shards:** before the broker installs a shard that `zoekt-index` wrote, it checks that the repository id and the name in the shard metadata are those of the job. It refuses a shard that does not match.

### 5. No network: the seccomp allow-list

The filter of each job refuses these calls:

| Call | Rule | Result |
| --- | --- | --- |
| `socket`, `socketpair` | each family except AF_UNIX | EACCES |
| `io_uring_setup`, `io_uring_enter`, `io_uring_register` | always | ENOSYS |
| `ptrace`, `process_vm_readv`, `process_vm_writev` | always | EPERM |
| `bpf`, `perf_event_open`, `userfaultfd`, `keyctl`, `add_key`, `request_key` | always | EPERM |
| System V IPC (`shmget`, `shmat`, `shmctl`, `msgget`, `msgsnd`, `msgrcv`, `msgctl`, `semget`, `semop`, `semtimedop`, `semctl`) and POSIX message queues (`mq_open`, `mq_unlink`) | always: these objects outlive the job, so a later job of another scope could read them | EPERM |
| `truncate` | always (Landlock below ABI 3 does not control it; `ftruncate` stays allowed) | EPERM |
| `unshare`, `setns`, `mount`, `umount2`, `pivot_root`, `open_tree`, `move_mount`, `fsopen`, `fsmount`; `clone` with a namespace flag; `clone3` | always, also when the runtime's own seccomp profile allows them (a Compose operator controls that profile) | EPERM (`clone3`: ENOSYS, so that the C library uses `clone`) |
| `inotify_init`, `inotify_init1`, `fanotify_init` | always: Landlock does not control a watch, so a watch on a folder outside the grants could show the names of the files of another scope | ENOSYS |
| A call of a foreign architecture (i386 or x32 on x86_64) | always | the process is killed |

- The Docker default profile stays in effect below this filter. The job filter does not depend on it: it refuses the namespace and mount calls itself, and the self-test checks them.
- The index step has no network, with no exception, in each language and each runtime.
- **Dependencies: "all" or "none". The CTO decides.** One rule for each language:
  - **None:** no step downloads dependencies. Each indexer runs on the checkout alone. The loss of each language is in the dependency table of the context.
  - **All:** each SCIP job whose indexer reads dependencies has a download step before the index step. It runs in the same sandbox. Only the download step has the network below. Then the index step runs on the result, with no network. Ruby, Debian, C and C++ read no downloaded dependencies, so they have no download step.
- The codesearch image ships `rust-src` for its Rust toolchain ([CTX-1861](https://linear.app/ctxpipe/issue/CTX-1861), [#1277](https://github.com/ctxpipe-ai/ctxpipe/pull/1277)). It is part of the toolchain, not a dependency, so both options have it.

**The download step (option "all").**

- **Same sandbox:** the same wrapper, job uid and Landlock grants as the index step (the checkout, the cache of the repository and the job folder), and the same child env allow-list as the index step (`indexerChildEnv.ts`). Thus the step sees no secret of the service, no other checkout, no `shared.git` and nothing of another scope.
- **Network only through the proxy:** the filter of the step is the filter of this decision with one change. A `socket` call for an inet stream socket goes to the wrapper (seccomp user notification). The wrapper makes an AF_UNIX socket and puts it into the job in place of the inet socket (`SECCOMP_IOCTL_NOTIF_ADDFD`). At the `connect` of that socket, the wrapper connects it to the egress proxy of the step, whatever address the job gave. A UDP, raw or other inet socket is refused, and each family other than AF_UNIX stays refused. Thus no real inet socket exists in the sandbox, and each TCP connection reaches only the proxy. A socket option at the TCP or IP level returns success with no call.
- **The egress proxy:** the broker starts one for each download step, on a UNIX socket in a folder that the job cannot reach. It accepts only `CONNECT` to port 443 of the registry hosts of the ecosystem of the step (the dependency table). It ends TLS with a certificate authority that the broker makes for the step. It forwards only a `GET` or `HEAD` request, with no query and no request header of the job other than a fixed list. Some ecosystems have a lock file: Go, Rust, npm, pnpm, yarn, Dart, PHP, and C# with `packages.lock.json`. For them, the broker reads the lock file from the commit of the job in `shared.git`, with git and an explicit `GIT_DIR` (decision 4). It does not read the lock file in the checkout, because an earlier job could have changed it. The proxy then allows only the paths of the listed dependencies and versions. Elsewhere (Maven, Gradle, Python, C# without a lock file), it allows the artifact and index paths of the registry. The Go module proxy, which fetches an unknown module from its origin, is always bound to the lock file. Thus a job cannot upload to an allowed host, and it cannot put data into a body, a query or a header. It resolves each name itself, and it refuses a private, loopback or link-local address. It logs each decision, has a size limit and a time limit, and stops at the end of the step. The job has no DNS, so a tool that does not use the proxy fails.
- **The commands:** the broker writes the proxy and the certificate authority into the settings of each tool in the job home: `HTTPS_PROXY` and the certificate file for most tools; the Java system properties (with `user.home` set to the job home) and the Maven settings file for Java, because Maven and the JVM do not read `HTTPS_PROXY` (probed). A build step that needs a host outside the list fails (probed: the Javadoc links), so the download step turns such steps off.
  - Go: `go mod download` with `GOTOOLCHAIN=local`. Rust: `cargo fetch --locked --manifest-path`, with the cwd outside the checkout. Python: a step in the sandbox reads the declared dependencies from `pyproject.toml` and gives them to `pip install --only-binary=:all: --target`. Dart: `dart pub get`. PHP: `composer install --no-scripts --no-plugins --no-dev`. C#: `dotnet restore`, then the index with `--skip-dotnet-restore`.
  - TypeScript and JavaScript, by the lock file: `npm ci --ignore-scripts`; `pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile`; yarn with `YARN_IGNORE_PATH=1`, so that each version runs the yarn of the image; yarn 1 with `--frozen-lockfile --ignore-scripts`. The plugins of yarn 2 or later in the repository still run.
  - Java (Maven): the download step and the index step run the same indexer command. The first pass has the proxy, and its output is dropped. The second pass has no network. Its index is the same as with open network (probed).
  - Kotlin and other Gradle builds: not proven. Gradle and the Kotlin compiler talk between their own processes over loopback TCP, and the swap sends each TCP connection to the proxy. Item 10 tries Gradle without a daemon and the Kotlin compiler in process. If that fails, Gradle builds stay without dependencies.
- **Runtimes:** the same mechanism on hosted EC2, on the Fargate self-host and in Compose. It needs no capability, no namespace and no iptables. Seccomp user notification with `ADDFD` and its `SEND` flag needs Linux 5.14, which is below the minimum of decision 8 (probed: see the egress probe in the context).
- **Residual:** repository code can run in the download step in some ecosystems (the evidence document). It sees only its own scope, and it reaches only artifact requests to the registry hosts of its ecosystem. In an ecosystem with no lock file, it can still encode data in which artifacts it requests. The registry operator sees the requests. Some registries publish a download count for each version. Thus a package owner who publishes N versions or package ids can read about log2(N) bits for each request, up to the size and time limits of the step. That is enough to send out a short secret of its own scope, such as a key in the repository. Option "none" has no such channel.

### 6. No shared state between repository scopes

- The indexer cache moves to `indexer-cache/<orgId>/<repoId>/cache/` (GOPATH, the Go caches, the npm cache, XDG, HOME, `CARGO_TARGET_DIR`). A job writes only the cache of its own repository. The 20 GB limit applies to the full tree; the cleanup removes the least recently used repository folders.
- `TMPDIR`, `JAVA_TOOL_OPTIONS=-Djava.io.tmpdir=…` and the temp settings of the other indexers point to the temp folder of the job. `/tmp` is not granted, because a shared `/tmp` lets a job read the files of another job.
- On Landlock below ABI 6, a job can connect to an abstract or a path AF_UNIX socket of another job (probed). Thus at most one job that can run repository code (a SCIP indexer job) is alive in a container at a time. The SCIP slot (`withScipIndexerSlot`) gives this today, and the reaper of decision 2 ends each process that a job leaves. `zoekt-index`, `ast-grep` and the broker listen on no UNIX socket. On ABI 6 or later, the wrapper also sets `LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET` and `LANDLOCK_SCOPE_SIGNAL`. A change that runs two SCIP jobs at once needs ABI 6 or a change to this ADR.

### 7. No tenant data in argv

- The argv of each process is readable by each other process (probed), and only a PID namespace hides it. No unprivileged PID namespace is possible on Fargate.
- Thus the broker keeps tenant data out of the argv of each child: it gives a path through the cwd, and a URL, a search pattern or a rule through a file in the job folder, stdin or the env (the env is closed, decision 3).
- git gives the remote URL to its HTTPS helper in argv. Thus a git network command (`clone`, `fetch`, `ls-remote`) and a SCIP job do not run at the same time in a container. The CTO accepted this rule on 2026-12-01.

### 8. Fail closed

- The minimum is **Landlock ABI 2** (Linux 5.19 or later, with `landlock` in the active LSM list). Hosted and Fargate have ABI 2 (probed). ABI 1 refuses each rename across folders, which can break build tools, so it is not accepted.
- The wrapper asks for each right of ABI 2 as a hard requirement. It adds the rights and scopes of a higher ABI when the kernel has them. It never runs a job with fewer rules than ABI 2 gives.
- The wrapper exits with code 125 and a message on stderr when a step of decision 2 fails. codesearch treats exit 125 as a failed phase with the issue "sandbox unavailable". It never repeats the job without the wrapper.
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
  - leave a process, an abstract AF_UNIX listener, a System V shared memory segment and a message queue behind for the next job of another scope.

  A test fails when one of these works. A marker in the job folder is allowed.

- **Broker:** the broker traps of the evidence document: a job writes links and git metadata that point to another scope, a symlink that the ownership walk must not follow, a FIFO where the broker reads, and a Zoekt shard with the repository id of another organization. The argv of the wrapper and of each child holds no org or repository id. A test fails when the broker reads, checks out or changes the owner of a file of another scope, or blocks.
- **Two tasks:** two codesearch tasks on one data volume (a rolling deploy): while the first task has a pool uid in use (also during its ownership walks) or runs the recovery, the second task must not take a pool uid, start an ownership walk or run the recovery.
- **Clean start:** a trap repository that, before the sandbox, wrote a hook and an fsmonitor command into a `shared.git`, a hard link to a file of another scope into its checkout, and a shard with symbols of another scope. After the first start with the sandbox, none of them is left, no hook runs, and the walk refuses the hard link.
- **Boundary:** a job of a repository that Workspace A links cannot read a repository that only Workspace B of the same organization links, and it cannot read a repository of another organization. A structural search with a token of Workspace A for a repository that only Workspace B links is refused.
- **Download step (option "all"):** a job in the download step tries each of these:
  - connect to a host outside the list, to the task credentials address, to the instance metadata address and to a private address;
  - connect to an allowed host on a port other than 443;
  - send to an allowed host a `PUT`, a `POST`, a query, an extra header, a path outside the artifact paths, and a module or package that the lock file does not list;
  - after an earlier SCIP job of the same repository added an unlisted module to the lock file in the checkout, fetch that module;
  - open a UDP, a raw and an IPv6 socket, and resolve a name without the proxy.

  A name of the list that resolves to a private address is refused. The test fails when a byte reaches a host outside the list, or when the proxy forwards one of these requests. After the step, the index step has no network.
- **Fail closed:** a test seccomp profile that refuses `landlock_create_ruleset` must give exit 125, a failed phase and no index. A start with a failed self-test must stop.
- **Runtimes:** the self-test runs on each start: hosted, the AWS CDK release test (Fargate with EFS) and the Compose smoke.
- A new indexer, a new indexer version or a new argv cannot merge without these tests.

### 10. The symlink check

- When the sandbox is live, codesearch removes the pre-run symlink check of ADR-078 decision 3. ADR-078 gets an amendment at that time.
- Until then, the ADR-078 check stays for pyrefly. The other indexers get no symlink check (the CTO's decision above): the sandbox is the fix, and config paths escape without a symlink (probed).
- The contained-path helpers of the broker stay (decision 4).

### 11. The build plan (sub-issues of CTX-1864, after the CTO accepts)

1. `packages/checkout-sandbox`: the wrapper crate, the reaper, its self-test, a release binary for linux x86_64 and arm64 in the codesearch image.
2. codesearch: `runInCheckoutSandbox` as the only start path for indexers, `zoekt-index` and `ast-grep`; the grants through a pipe; the exclusive job uid pool; writers and readers; the `lchown` walks; the volume lock and the recovery at start; the start self-test; exit 125.
3. codesearch broker: explicit `GIT_DIR` and `GIT_WORK_TREE` and the git env allow-list; the contained helpers for `detectLanguages.ts`, `typeScriptProjects.ts` and the shard reads; no tenant data in argv; no overlap of git network commands and SCIP jobs; the check of the repository id and the name of each Zoekt shard before install.
4. codesearch: the indexer cache for each repository, the temp settings of each indexer, the job folder.
5. The trap tests of decision 9 in the codesearch image lane.
6. The quality check: the real-indexer tests and the accuracy harnesses of each language, with the sandbox on, on public repositories. The result goes into the PR of item 2.
7. Runtimes: the CDK codesearch task as root with the capability drops of decision 2 (also hosted and Compose), an EFS access point that keeps the client uids, `ClientRootAccess` for the codesearch task role only, with a check of the write path and the owners on EFS; the self-test in the AWS CDK release test and the Compose smoke; the kernel minimum in the self-host docs.
8. ADR-078 amendment: remove the pyrefly symlink check.
9. **A clean start.** Data that was written before the sandbox is not trusted. Thus the first start with the sandbox deletes and rebuilds all data that a job could change: a new layout version of `REPO_CACHE_DIR` (`layoutReset.ts`) removes each clone, checkout and indexer cache; each repository is indexed again; each Zoekt shard and SCIP index is replaced, in S3 too.
10. **Option "all" only: the download step.** The download filter and the socket swap in the wrapper, the egress proxy in the broker, the download command of each ecosystem, the certificate authority setting of each tool, and their trap tests. The codesearch image gets pnpm and yarn, so that a repository with their lock file can download with its own tool.

## Consequences

- Cross-Workspace reads through symlinks and config paths stop by construction, for each indexer, also for a way that a new version adds.
- Repository code in an indexer reaches only its own repository scope. It cannot read the process data of the server or of another job, cannot signal them, and cannot write another checkout, a `shared.git`, a cache or a shard of another repository. It has no network.
- The cost is less than 1 ms and no memory per job, plus two `lchown` walks of the checkout and the repository cache for each SCIP job. The 6 GiB codesearch budget does not change.
- Disk use grows: each repository has its own Go module and build caches.
- With option "none", each language loses the symbols of its dependencies (the dependency table). Java, Kotlin, Dart and PHP give no index (the dependency table), and C# loses 20%. Gradle can also need a loopback TCP socket, which the filter refuses; the quality check (item 6) measures it.
- With option "all", each SCIP job of a language with a registry gets a download step: more time, disk in the cache of each repository, and network load. Java runs two passes when its cache is empty. Code that runs in the download step reaches only `GET` and `HEAD` on the registry hosts of its ecosystem.
- A git network command waits while a SCIP job runs in the same container, and the reverse. This slows two concurrent pipelines.
- A Compose self-host on a kernel without Landlock ABI 2 cannot start codesearch.
- Residual risks: Landlock does not control `stat` and `readlink`, so a job can test if a path exists. It cannot read a file or list a folder. Below ABI 5, device `ioctl` is not controlled. A job can see the opaque org and repository ids of a concurrent `zoekt-index` or `ast-grep` only if they are in argv; decision 7 moves them to the cwd, which is closed.

## Rejected options

- **User namespaces with bubblewrap.** Fargate refuses user namespaces, and it allows no `CAP_SYS_ADMIN` and no custom seccomp profile (probed). On hosted EC2, it works only with `seccomp=unconfined` and a bound `/proc` (probed). ECS gives that only through a privileged task or a daemon-wide seccomp profile, and both also remove the Docker filter from the Bun server.
- **gVisor.** Rootless `runsc` needs user namespaces, so it cannot start on Fargate or in a default container. On hosted EC2, it works as a Docker runtime (probed), but codesearch must then drive the Docker daemon, which is root on the host.
- **A container or task for each job.** On hosted EC2, a container per job starts in about 250 ms (probed), but codesearch needs the Docker socket or a new launcher service. On Fargate, a task per job pulls the full image, and the checkout must move to a volume with an access point for each repository. It would also give a PID namespace, which hides the argv of other processes (decision 7). It stays possible as a later second layer on hosted. It does not apply to the Fargate self-host.
- **A uid for each repository with file modes only.** It does not block config paths that the modes miss, and it does not block the network. The job uid of decision 2 is for signals and process data; Landlock decides the files.
- **The symlink check for each indexer.** It misses the config paths that climb out, and it does nothing against repository code (probed).
- **A sandbox that shows all repositories of the Workspace.** The Workspace is the boundary, but no indexer needs a second repository, and no index phase knows the Workspace. A scope for each repository enforces the boundary more strictly and more simply.
- **A download for Go and Rust only, by the broker.** It gave the same index as with network for both (probed), but the CTO chose one rule for each language.
- **A download step outside the sandbox.** The package tools read the config of the repository, and in one probe a download ran repository code; the detail is in the CTX-1864 evidence document. Outside the sandbox, that code runs with the rights of the server.
- **An egress filter with iptables or a network namespace for the download step.** It needs `CAP_NET_ADMIN` or user namespaces. Fargate gives neither (probed for user namespaces).
- **A Landlock TCP rule on ABI 4 or later as a second network block.** The seccomp allow-list already refuses each inet socket on each ABI. A second rule adds no case that a trap can see.
