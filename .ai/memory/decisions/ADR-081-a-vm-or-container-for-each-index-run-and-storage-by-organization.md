# ADR-081: A VM or container for each index run, and storage separated by organization

**Status:** Proposed (2026-12-05). The measured full index runs of step 1 of decision 10 must meet the target of decision 4 before the CTO accepts it. | **Date:** 2026-12-05 | **Tags:** codesearch, scip, zoekt, security, sandbox, agentcore, docker, efs, self-host | **Amends:** [ADR-079](ADR-079-a-sandbox-for-each-workspace-around-its-checkouts.md)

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
| The same, with the checkout mounted read-write | 20 | 114 ms | 107 ms | 144 ms |
| The same, and the job lists each file of the checkout | 5 | 173 ms | 167 ms | 206 ms |
| A job that gets a copy of the checkout (a tar stream into the job) | 5 | 7,317 ms | 7,240 ms | 7,435 ms |
| A job that gets a copy of `cli/cli` at `a2e5290` (32 MB, 1,713 files) | 5 | 752 ms | 746 ms | 768 ms |

A mount, read-only or read-write, adds about 1 ms. A copy adds about 0.6 s for a mid-size checkout and about 7 s for a large one (each copy row holds a second container start of about 112 ms). These are container starts, not index runs: step 1 of decision 10 measures full index runs (decision 10).

**AgentCore.** ADR-061 measured the create of a new AgentCore session at p50 4.4 s. A warm pool hides it for chat (ADR-061, CTX-1323). No measurement of an AgentCore session for indexing exists yet.

## Decision

### 1. The unit is one index run of one repository

Each index run of one repository gets its own VM or container. Each of its sandboxed processes runs in it: each SCIP indexer process, each `scip-typescript` and `scip-tsrs` project, and `zoekt-index`. The `checkout-sandbox` wrapper of ADR-079 stays inside, as a second layer, for each process.

- **Why not one for each process.** A container start costs 110 to 280 ms. A SCIP indexer process takes 1.2 s at p50, so one container for each process adds 10% to 24% to that process, and about 10% to a run. One for each run adds 1% to 2% of a typical run.
- **What stays in codesearch.** The broker steps of ADR-079 decision 4 (git, the clone and the checkout, the merge of the shards), the reads (files, tree, glob, search, graph) and the structural search. They run no repository code, so a user request gets no added time.
- The VM or container of a run is never used for a second run, also not of the same repository. It ends at the end of the run.

### 2. The runtimes

**Hosted: an AgentCore Runtime microVM** ([ADR-061](ADR-061-hosted-ctxpipe-on-aws-behind-cloudflare.md) decision 14). A microVM has its own kernel, so a kernel gap in a run does not reach the codesearch host.

- **Its own runtime.** Index runs use a separate AgentCore runtime, not the chat runtime. Its execution role allows only the image pull of the index image. ADR-061 decision 15 lets only backend roles invoke a runtime. For this runtime only, the resource policy, the SCP and the endpoint condition of decision 15 also admit the codesearch task role, and that role may invoke only this runtime, through the same `bedrock-agentcore` endpoint. codesearch can thus never reach a chat session.
- **No route, with one known exception.** The runtime runs in its own VPC, as the chat sandboxes do (ADR-061 decision 16): no internet gateway, no NAT, no peering, no VPC endpoint, a security group with no egress, and a DNS Firewall that blocks each name and fails closed. A subnet with no route still reaches the VPC resolver, so the DNS Firewall keeps a run from sending data out in DNS queries. Its logs and its output leave through the response stream of the invoke, not through a network path. The exception: AgentCore serves the credentials of the execution role at `169.254.169.254`, and nothing in the microVM can close that address (ADR-061 decision 16). The index execution role allows only the image pull of the index image, so these credentials reach nothing else (trap 4). If step 1 of decision 10 shows that the runtime also needs a VPC endpoint in its subnets, the build stops, and the CTO decides.
- **A warm pool**, as for chat (CTX-1323), so that a run does not wait for the create of a session (about 4.4 s, ADR-061).

**Self-host: one container for each run, on a Docker daemon for index runs only.** A container shares the kernel of its host. In the AWS CDK, the index host is its own EC2 host, so a kernel gap in a run reaches that host, but not the codesearch task or the chat sandbox host. In Compose, the index `dind` runs on the one host of each service, so a run gets the namespace boundary of decision 6 but no kernel boundary: a kernel gap there reaches each service of the host, as today.

- **Not the chat daemon.** The mTLS client certificate of the chat daemon of [ADR-049](ADR-049-self-host-chat-sandbox-stock-docker.md) is root on the chat sandbox host, which also runs Agent Vault and each chat sandbox. Index runs therefore use their own daemon: a second `dind` service in Compose, and a second EC2 host in the AWS CDK.
- **A fixed runner, not the Docker API.** codesearch never holds a Docker client certificate. A small runner on the index host holds it, and it accepts from codesearch only a run spec: the organization, the repository and the run id. The runner itself sets the rest: the pinned index image, the paths of that one repository (decision 3), `--network none`, `--cap-drop ALL` plus the capabilities of the wrapper (ADR-079 decision 2), no privileged flag, a memory limit and a PID limit. codesearch authenticates to the runner with a client certificate of its own, which the runner accepts only for its run spec.

### 3. How the checkout gets into the run, and how the output comes back

The SCIP jobs of ADR-079 need a writable checkout: some indexers write into it (`index.scip` of scip-php and debian-lsp), and the broker gives the checkout to the job uid and back (ADR-079 decisions 2 and 4). So each run gets a checkout that it can write.

- **Self-host: a read-write mount, never a copy.** The index host mounts the codesearch data (the Compose volume, or the EFS access point of the organization, decision 5). The run container mounts only the checkout, the cache and the job folder of its one repository (a Docker volume subpath or a bind mount), read-write. The broker steps of ADR-079 decision 4 (the ownership walks, the checkout lock, the contained reads of the output) stay in codesearch, before and after the run, on the same files. A mount adds about 1 ms (measured above).
- **Hosted: a copy for each run, never a mount.** A microVM cannot mount the codesearch host volume, and a mount of a shared network file system would let code that escapes the wrapper in one run mount the storage of other organizations (ADR-061 rejects a shared EFS or S3 Files mount for this reason). So codesearch streams the published checkout of the one repository into the run as a tar in the invoke, and the run writes it into its own disk. A copy costs about 0.6 s for a mid-size checkout and about 7 s for a large one (measured above), so a large repository does not meet the target of decision 4. Step 1 of decision 10 measures it on AgentCore, with the documented size limits of an invoke and of its response. A checkout above the invoke limit goes into the same session in parts; if that misses the target, the CTO decides.
- **The hosted output is untrusted.** Code that escapes the wrapper in the microVM writes the response stream, and codesearch is root on the data of each organization. So codesearch never unpacks the stream with a general tar tool. It reads the stream itself and accepts only a regular file with an expected name (the shard of each indexer of the run and the Zoekt shards), with no path part, no link, no special file and no owner or mode of the stream, below a size and a count limit. It writes each accepted file through the contained write of ADR-079 into the job folder, and it refuses the whole stream at the first other entry. Then the broker checks each output as today (`verifyShard`), and it merges the shards outside the run.
- **A hosted run gets no repository cache.** A cache that comes back would be a tree that the run controls, which the rule above does not accept. Step 1 of decision 10 measures the cost of a run with no cache.

### 4. The targets

- Added time for each index run: under 5% of a typical run (about 0.7 s). A container start with a mount (113 ms local, 208 to 281 ms on EC2) is below it, but no full index run is measured yet. Step 1 of decision 10 measures full runs, with and without the run container, on a mid-size and a large repository, on self-host and on AgentCore. A runtime that misses the target at p50 goes back to the CTO with its numbers before its build starts.
- Added time for a read request: 0. No read goes through a VM or a container.

### 5. Storage separated by organization (layer 3)

- **EFS (the AWS CDK):** one access point for each organization, with its own root folder and an IAM policy that lets only the codesearch task and the index host mount it. The access point enforces **no** POSIX user: an enforced user maps each request to one uid, and the job uids and the ownership walks of ADR-079 need the real uids (ADR-079 requires an access point without a fixed POSIX user for this reason). The root folder of the access point is the boundary.
- **The hosted host volume and Compose:** one folder for each organization, `root:root 0711`, as the organization folders of ADR-079 decision 6.
- The server reads through the path of the organization of the token. It never opens a path of another organization.
- A run gets only the paths of its one repository (decision 3), never the area of its organization.
- **The limit:** the index host is root, and it can mount the access point of each organization. Layer 3 keeps a run container to its mount; it does not stop a run that gets root on the index host.
- **The EFS check:** a mount of the access point of organization A finds no path of organization B (the root folder confines it), and a file that a job uid writes there keeps that uid, so the walk back to root of ADR-079 works.

### 6. The acceptance traps

Each trap runs in the image lane of the runner of each runtime (the Docker runner for self-host, the AgentCore runner for hosted), with two runs of two organizations at the same time. Each must fail first, against the shared container of ADR-079.

1. **No `/proc` of another run.** A process of run A lists `/proc` and reads `cmdline`, `status` and `environ` of each entry. It finds no process of run B and no process of the codesearch server. Each run has its own PID namespace.
2. **No abstract socket of another run.** Run B listens on an abstract AF_UNIX socket. A probe in run A connects to that name, with the seccomp socket deny turned off for the probe only, so that the trap tests the namespace and not the filter. The connect fails (`ECONNREFUSED`). Each run has its own network namespace.
3. **No `stat` out of its own view.** A process of run A calls `stat`, `lstat` and `readlink` on the paths of run B, of another repository of its own organization, of another organization, and on the data root of codesearch. Each gets `ENOENT`, not `EACCES`, so the result shows nothing of the path. Each run has its own mount namespace that holds only its paths and the image.
4. **No network.** A probe in a run, with the seccomp socket deny turned off for the probe only, connects to an address of the codesearch server, to a VPC address and to a public host. Each connect fails. The probe also looks up a name under a domain whose authoritative DNS server the test controls. The lookup fails, and that server gets no query. On self-host, a connect to `169.254.169.254` fails too. On hosted, that address answers (decision 2): the probe gets the credentials of the execution role, and each call with them other than the image pull of the index image gets `AccessDenied`.
5. **No write out of the job folder from the output (hosted).** A run sends an output stream with a `..` path, an absolute path, a symlink, a hard link, a device file, an unexpected name and a file above the size limit. codesearch refuses the stream, and no file changes out of the job folder.

### 7. The seccomp denies

- **memfd stays refused** in each run. No indexer needs it, and the full image lane passes with it. A memory limit of the run container also counts memfd pages, but the deny keeps one rule for each runtime and costs nothing.
- **The socket deny stays for each family except AF_UNIX.** Inside a run, `--network none` (self-host) or a microVM with no route (hosted, except its metadata address of decision 2) already blocks the network (trap 4), and the deny keeps that block in the kernel too.
- **AF_UNIX comes back only inside a run, and only when trap 2 passes in that runtime.** A UNIX socket then reaches only the processes of its own run. The wrapper gets a grant for it from the runner, so the shared container of ADR-079 never allows it.

### 8. C# comes back only under this isolation

C# keeps the clean skip `sandbox_unsupported` in the shared container of ADR-079: the build host of scip-dotnet needs a UNIX socket there. C# comes back only in a run of decision 1, with the AF_UNIX grant of decision 7, after trap 2 passes in that runtime. The image then also gets the .NET SDK, the reference packs and scip-dotnet (about 870 MB), with no restore and no network (ADR-079, the CTO's "none").

### 9. Failure modes: no fallback to the shared container

- **No warm microVM (hosted).** The run creates a new session (about 4.4 s, ADR-061) and waits. It never runs in the codesearch container.
- **A run that times out, or a VM or container that ends.** The runner ends the run and its VM or container. The index phase fails with an indexer failure, as a timeout of ADR-079 does: the repository shows `complete_with_issues`, and the next run starts in a new VM or container.
- **A self-host with no index host, or a runner that does not answer.** The index phases that run repository code fail closed with a clear error, as chat does (ADR-049). The clone, the reads and the search of indexes that exist keep working. codesearch never runs an indexer in its own container instead.

### 9a. Recovery after a crash of codesearch (self-host)

A self-host run container writes the checkout, the cache and the job folder of its repository on the shared data (decision 3), and the `reap-all` of ADR-079 sees only the processes of the codesearch container. So before codesearch recovers the files of a run (the walk back to root, the removal of a job folder) or gives its job uid to another run, it asks the runner to end each run container (each has the label of the runner) and waits until the runner confirms that none is left. While the runner does not confirm, these steps and each new run stay blocked, and the index phases fail closed (decision 9). A hosted run writes no shared file, so a crash of codesearch only loses its response; the runner stops each session of the index runtime at the start.

### 10. The order of the work (issues under the epic CTX-1864, after CTX-1898)

1. **Measure full index runs.** On self-host (Compose) and on an AgentCore runtime for indexing in the self-host test account: a full run of a mid-size and a large repository, with and without the run container or microVM, with the checkout path of decision 3 and with the claim of a warm session. Gate: decision 4.
2. **Storage by organization** (decision 5): the EFS access points, the host folders, the reads through the path of the organization, and the EFS check.
3. **The runner interface in codesearch and the Compose runner** (decisions 1 to 3), with traps 1 to 4 of decision 6.
4. **The AWS CDK index host and its runner**, with the EFS mount of decision 3.
5. **The hosted runner** on its own AgentCore runtime, with its roles, its warm pool and the output reader of decision 3 (decision 2), with the five traps of decision 6.
6. **C#** (decision 8): the AF_UNIX grant of decision 7, scip-dotnet in the image, and its references measured again.

## Consequences

- A Landlock or folder-mode gap, and the shared `/proc`, abstract sockets and paths of the shared container, reach only the run (decisions 1 and 6).
- A kernel gap: on hosted, it reaches only its microVM, which holds only the copy of its one repository. In the AWS CDK, it reaches the index host and the access points that it mounts, but not the codesearch task or the chat sandbox host. In Compose, it reaches each service of the host, as today: Compose gets the namespace boundary, not a kernel boundary.
- A container start costs about 1% to 2% of a typical run on self-host. A hosted run also pays for the copy of its checkout. The cost of full runs is known only after step 1 of decision 10.
- Self-host needs an index host with its own Docker daemon and runner: a second `dind` service in Compose, a second EC2 host in the AWS CDK. A self-host without it gets no new SCIP or Zoekt indexes.
- The codesearch task role of hosted may invoke one AgentCore runtime, the index runtime.
- C# can come back, at about 870 MB of image size.
- The `checkout-sandbox` wrapper, its traps and its denies stay. This ADR adds a layer; it removes none.

## Rejected options

- **A VM or container for each indexer process.** It adds 10% to 24% to a process of 1.2 s (decision 1).
- **A copy of the checkout into each self-host run.** The index host can mount the checkout, and a copy costs about 7 s on a large repository (measured).
- **A mount of organization storage into a hosted microVM.** Code that escapes the wrapper could mount the storage of other organizations (ADR-061 rejects a shared mount for chat for the same reason).
- **The chat Docker daemon for index runs.** Its client certificate is root on the host of each chat sandbox and of Agent Vault (decision 2).
- **A container on the hosted codesearch host for each run.** It shares the kernel with the data of each organization, so a kernel gap still reaches that data.
- **A general tar extract of the hosted output, or a cache that a hosted run gives back.** The run controls the stream, so its paths and links could write out of the job folder (decision 3).
- **A fallback to the shared container when no VM or container is free.** A gap in the outer layer would then silently remove it. The run waits or fails closed (decision 9).
- **AF_UNIX for each job in the shared container.** An abstract socket reaches each job of the container (ADR-079, probed). C# waits for decision 8.
- **Remove the socket and memfd denies inside a run.** The namespaces block the cross-run paths, but the denies cost nothing for the supported indexers, and they keep one filter for each runtime. Only AF_UNIX comes back, for C#, under trap 2.
