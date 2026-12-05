# ADR-081: A VM or container for each index run, and storage separated by organization

**Status:** Proposed (2026-12-05). The hosted measurements of sub-issue 1 must meet the targets below before the CTO accepts it. | **Date:** 2026-12-05 | **Tags:** codesearch, scip, zoekt, security, sandbox, agentcore, docker, efs, self-host | **Amends:** [ADR-079](ADR-079-a-sandbox-for-each-workspace-around-its-checkouts.md)

Ticket: [CTX-1937](https://linear.app/ctxpipe/issue/CTX-1937). Epic: [CTX-1864](https://linear.app/ctxpipe/issue/CTX-1864). This work starts after the sandbox go-live ([CTX-1898](https://linear.app/ctxpipe/issue/CTX-1898)), and it does not delay it.

On 2026-12-02, the CTO asked for a stronger boundary than the process sandbox of ADR-079, with no added latency for user requests, and approved this plan: a VM or container for each indexing job (layer 1) and storage separated by organization (layer 3). Layer 2, the public-key token check, is [ADR-080](ADR-080-codesearch-tokens-signed-with-an-ed25519-key.md).

## Context

### The boundary today

ADR-079 runs each SCIP indexer, `zoekt-index` and `ast-grep` job in `checkout-sandbox`: a job uid, Landlock, the scope folder modes and a seccomp filter, inside the one codesearch container. That container holds the data of each organization. The traps of ADR-079 close each known path. But each job shares the kernel view of the container with each other job and with the server:

- **`/proc`.** A job sees each process of the container in `/proc`. The job uid stops the reads of process memory and of `environ`, and decision 7 of ADR-079 keeps tenant data out of argv. But the list of processes and their argv are visible.
- **Abstract sockets.** An abstract AF_UNIX socket belongs to the network namespace, not to a folder. Landlock does not control it. A job of another scope can connect to it, and ADR-079 measured this (`connected`, data received). So the seccomp filter refuses each `socket()` call, also AF_UNIX (CTX-1891).
- **`stat`.** Landlock does not control `stat` and `readlink`. The scope folder modes of ADR-079 decision 6 close the paths of other scopes, but each path of the container is still a name that the kernel resolves.

A gap in the kernel, in Landlock or in a folder mode then reaches the data of other organizations.

### What the denies cost

The socket deny gives C# no index. The MSBuild build host of scip-dotnet connects to its own UNIX socket (`BuildHostProcessManager.BuildHostProcess.ConnectAsync` gets `SocketException (13): Permission denied` from `Socket..ctor`, measured 2026-12-05 in the CTX-1928 image). Thus C# keeps the clean skip `sandbox_unsupported`. With a socket (before CTX-1891), the Scrutor v5.0.2 probe lost 34.5% of its references (17.5% with the net8 reference pack only), with `--skip-dotnet-restore`, SDK 11 and the net8/9/10 reference packs. The .NET SDK, the reference packs and scip-dotnet add about 870 MB to the image.

The memfd deny (CTX-1928) costs nothing today: the full image lane, with each real indexer (the JVM and Node too), passes with it.

### The measurements

**Production index runs.** HyperDX traces of the production `codesearch` service, 2026-11-21 to 2026-12-05:

| Span | Count | p50 | p90 |
| --- | --- | --- | --- |
| `scip.indexer.process` (one SCIP indexer process) | 11,701 | 1.17 s | 10.7 s |
| `scip.typescript.project` | 8,869 | 1.22 s | 11.5 s |
| `POST /:repoId/index/clone-checkout` | 2,945 | 3.40 s | 10.2 s |
| `POST /:repoId/index/zoekt` | 2,069 | 4.05 s | 4.88 s |
| `POST /:repoId/index/merge-scip` (one for each run) | 2,064 | 0.11 s | 1.90 s |

A run has 5.7 SCIP indexer processes on average (11,701 / 2,064). A typical run thus takes about 14 s: the clone (3.4 s), Zoekt (4.0 s) and the SCIP processes (5.7 × 1.2 s). A user read (`GET /:repoId/index/scip/:lang` and the read routes) takes about 1 ms and runs no repository code.

**A container for each job, EC2.** ADR-079 measured a warm container start with `--network none` and one mounted checkout on the hosted EC2 host (`r7g.large`, Docker 25): 208 to 281 ms.

**A container for each job, local Docker.** Docker 28.4 on a Linux VM with 24 CPUs (2026-12-05). The image is the codesearch test image. The checkout is `kubernetes/kubernetes` at `2e961392` (383 MB, 32,096 files) in a Docker volume. Each run is `docker run --rm --network none --cap-drop ALL`, with `--mount type=volume,src=<volume>,dst=/w,readonly,volume-subpath=<checkout>` for a mount, and a `tar -cf -` of the checkout piped into `tar --no-same-owner -xf -` in the job for a copy. The time is the wall time of the `docker run` call, after one warm-up run.

| Job | Runs | Median | Min | Max |
| --- | --- | --- | --- | --- |
| An empty job (`--network none --cap-drop ALL`, no mount) | 20 | 112 ms | 105 ms | 337 ms |
| The same, with the checkout mounted read-only | 20 | 113 ms | 103 ms | 127 ms |
| The same, and the job lists each file of the checkout | 5 | 173 ms | 167 ms | 206 ms |
| A job that gets a copy of the checkout (a tar stream into the job) | 5 | 7,317 ms | 7,240 ms | 7,435 ms |

A read-only mount adds about 1 ms. A copy of a large checkout adds about 7 s, half of a typical run.

**AgentCore.** ADR-061 measured the create of a new AgentCore session at p50 4.4 s. A warm pool hides it for chat (ADR-061, CTX-1323). No measurement of an AgentCore session for indexing exists yet.

## Decision

### 1. The unit is one index run of one repository

Each index run of one repository gets its own VM or container. Each of its sandboxed processes runs in it: each SCIP indexer process, each `scip-typescript` and `scip-tsrs` project, and `zoekt-index`. The `checkout-sandbox` wrapper of ADR-079 stays inside, as a second layer, for each process.

- **Why not one for each process.** A container start costs 110 to 280 ms. A SCIP indexer process takes 1.2 s at p50, so one container for each process adds 10% to 24% to that process, and about 10% to a run. One for each run adds 1% to 2% of a typical run.
- **What stays in codesearch.** The broker steps of ADR-079 decision 4 (git, the clone and the checkout, the merge of the shards), the reads (files, tree, glob, search, graph) and the structural search. They run no repository code, so a user request gets no added time.
- The VM or container of a run is never used for a second run, also not of the same repository. It ends at the end of the run.

### 2. The runtimes

- **Hosted:** an AgentCore Runtime microVM ([ADR-061](ADR-061-hosted-ctxpipe-on-aws-behind-cloudflare.md) decision 14), from a warm pool as for chat (CTX-1323). It has no network route: no Agent Vault, no VPC endpoint other than the logs, and an execution role that allows only the image pull and the log writes (ADR-061 decision 16). It gets the checkout of its one repository and the cache of that repository, and it gives back only the index output.
- **Self-host:** the Docker daemon of the chat sandboxes ([ADR-049](ADR-049-self-host-chat-sandbox-stock-docker.md)), over TCP with mutual TLS. codesearch never mounts a Docker socket. Each run is one container with `--network none`, `--cap-drop ALL` (plus the capabilities of the wrapper, ADR-079 decision 2), a memory limit and a PID limit. Compose uses the `dind` service. The AWS CDK uses the EC2 sandbox host.

### 3. How the checkout gets into the run, and how the output comes back

**A read-only mount, never a copy.** A copy of a large checkout costs 7 s (measured above).

- **Self-host, Compose:** the `dind` service mounts the codesearch data volume. The run container mounts only the checkout of its repository (read-only), the cache of that repository and its job folder (read and write). A Docker volume subpath does this (`volume-subpath`, measured above).
- **Self-host, AWS CDK:** the EC2 sandbox host mounts the EFS access point of the organization (decision 5). The run container mounts the paths of its one repository from it, as in Compose.
- **Hosted:** sub-issue 1 measures two options and picks the faster one that meets the target: (a) the microVM mounts the storage of the organization (decision 5) and only the paths of its repository; (b) codesearch streams the checkout as an uncompressed tar from the published checkout. Option (b) on `kubernetes/kubernetes` costs about 7 s on the local probe, so it meets the target only for small repositories.
- **The output** is the shard of each indexer and the Zoekt shard, written into the job folder of the run. The broker then checks each output as today (`verifyShard`, the contained reads of ADR-079), and it merges the shards outside the run.

### 4. The targets

- Added time for each index run: under 5% of a typical run (about 0.7 s). The local container (113 ms) and the EC2 container (208 to 281 ms) meet it. The hosted run must show a measured p50 under 0.7 s for the claim of a warm microVM plus the checkout path of decision 3.
- Added time for a read request: 0. No read goes through a VM or a container.

### 5. Storage separated by organization (layer 3)

- Each organization gets its own storage area: on EFS, one access point for each organization, with its own POSIX uid and root folder; on the hosted host volume and in Compose, one folder for each organization, owned by its own uid, mode `0700`.
- The server reads through the path of the organization of the token. It never opens a path of another organization.
- A run gets only the paths of its one repository (decision 3), never the area of its organization.

### 6. The acceptance traps

Each trap runs in the image lane of the runner of each runtime (the Docker runner for self-host, the AgentCore runner for hosted), with two runs of two organizations at the same time. Each must fail first, against the shared container of ADR-079.

1. **No `/proc` of another run.** A process of run A lists `/proc` and reads `cmdline`, `status` and `environ` of each entry. It finds no process of run B and no process of the codesearch server. Each run has its own PID namespace.
2. **No abstract socket of another run.** Run B listens on an abstract AF_UNIX socket. A probe in run A connects to that name, with the seccomp socket deny turned off for the probe only, so that the trap tests the namespace and not the filter. The connect fails (`ECONNREFUSED`). Each run has its own network namespace.
3. **No `stat` out of its own view.** A process of run A calls `stat`, `lstat` and `readlink` on the paths of run B, of another repository of its own organization, of another organization, and on the data root of codesearch. Each gets `ENOENT`, not `EACCES`, so the result shows nothing of the path. Each run has its own mount namespace that holds only its paths and the image.

### 7. The seccomp denies

- **memfd stays refused** in each run. No indexer needs it, and the full image lane passes with it. A memory limit of the run container also counts memfd pages, but the deny keeps one rule for each runtime and costs nothing.
- **The socket deny stays for each family except AF_UNIX.** Inside a run, `--network none` (self-host) or a microVM with no route (hosted) already blocks each network, and the deny keeps that block in the kernel too.
- **AF_UNIX comes back only inside a run, and only when trap 2 passes in that runtime.** A UNIX socket then reaches only the processes of its own run. The wrapper gets a grant for it from the runner, so the shared container of ADR-079 never allows it.

### 8. C# comes back only under this isolation

C# keeps the clean skip `sandbox_unsupported` in the shared container of ADR-079: the build host of scip-dotnet needs a UNIX socket there. C# comes back only in a run of decision 1, with the AF_UNIX grant of decision 7, after trap 2 passes in that runtime. The image then also gets the .NET SDK, the reference packs and scip-dotnet (about 870 MB), with no restore and no network (ADR-079, the CTO's "none").

### 9. Failure modes: no fallback to the shared container

- **No warm microVM (hosted).** The run creates a new session (about 4.4 s, ADR-061) and waits. It never runs in the codesearch container.
- **A run that times out, or a VM or container that ends.** The runner ends the run and its VM or container. The index phase fails with an indexer failure, as a timeout of ADR-079 does: the repository shows `complete_with_issues`, and the next run starts in a new VM or container.
- **A self-host with no sandbox host, or a daemon that does not answer.** The index phases that run repository code fail closed with a clear error, as chat does (ADR-049). The clone, the reads and the search of indexes that exist keep working. codesearch never runs an indexer in its own container instead.

### 10. The order of the work (sub-issues of CTX-1937, after CTX-1898)

1. **Hosted probe.** An AgentCore runtime for indexing in the self-host test account: the claim of a warm session, and options (a) and (b) of decision 3 on `kubernetes/kubernetes`. Gate: decision 4. If the hosted run cannot meet it, the hosted path uses a container for each run on the hosted EC2 host (208 to 281 ms, ADR-079), driven through a TLS Docker daemon as in ADR-049. The CTO decides that change.
2. **Storage by organization** (decision 5): the EFS access points, the host folders and the reads through the path of the organization.
3. **The runner interface in codesearch** (decision 1), with the Docker runner and the three traps of decision 6, first on Compose.
4. **The AWS CDK runner** on the EC2 sandbox host, with the EFS mount of decision 3.
5. **The hosted runner** on AgentCore, with its warm pool.
6. **C#** (decision 8): the AF_UNIX grant of decision 7, scip-dotnet in the image, and its references measured again.

## Consequences

- A kernel, Landlock or folder-mode gap in one run reaches only the data of that run, not the data of other organizations.
- A typical index run gets about 1% to 2% slower on self-host. The hosted cost is known only after sub-issue 1.
- Self-host needs the chat sandbox host for indexing too. A self-host without it gets no new SCIP or Zoekt indexes.
- C# can come back, at about 870 MB of image size.
- The `checkout-sandbox` wrapper, its traps and its denies stay. This ADR adds a layer; it removes none.

## Rejected options

- **A VM or container for each indexer process.** It adds 10% to 24% to a process of 1.2 s (decision 1).
- **A copy of the checkout into each run.** It costs 7 s on a large repository (measured).
- **A fallback to the shared container when no VM or container is free.** A gap in the outer layer would then silently remove it. The run waits or fails closed (decision 9).
- **AF_UNIX for each job in the shared container.** An abstract socket reaches each job of the container (ADR-079, probed). C# waits for decision 8.
- **Remove the socket and memfd denies inside a run.** The namespaces block the cross-run paths, but the denies cost nothing for the supported indexers, and they keep one filter for each runtime. Only AF_UNIX comes back, for C#, under trap 2.
