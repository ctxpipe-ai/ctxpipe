# ADR-081: One Nitro sandbox for each index run

**Status:** Proposed 2026-12-06 (draft for the gortex lead, who takes it to the CTO) | **Date:** 2026-12-06 | **Tags:** codesearch, scip, zoekt, security, sandbox, nitro, ecs, self-host

Ticket: [CTX-1937](https://linear.app/ctxpipe/issue/CTX-1937). Epic: [CTX-1858](https://linear.app/ctxpipe/issue/CTX-1858). Replaces the job wrapper and the broker lock of [ADR-079](ADR-079-a-sandbox-for-each-workspace-around-its-checkouts.md) (decisions 2, 3, 5 to 8 and 10). When the CTO accepts this ADR, ADR-079 gets the status "superseded in part by ADR-081".

## Context

### The problem with one shared container

ADR-079 runs each indexer job in the codesearch container, under a job uid, Landlock and a seccomp filter. All jobs of all organizations share that container: its process list (`/proc`), its network namespace, its mount view, `/dev/shm`, and the data volume. Each shared part needed its own rule, and each rule has a cost:

- git gives the remote URL to its HTTPS helper in argv, and each process can read each argv. So no git network command runs while a job runs (ADR-079 decision 7). On 2026-12-05, one long Go job held each clone of each organization for 1,280 s, and the pipelines answered 4,993 requests with HTTP 429 in that hour.
- A job cannot get a socket (the seccomp ban), so C# cannot index: its MSBuild host needs a UNIX socket.
- `/dev/shm` is shared, so scip-clang needed a scratch grant with its own memory count, an inode limit, a check of the folder mode and a reaper rule (CTX-1928). An unmapped memfd escapes the memory count, so no job can make one.
- Before and after each job, the broker gives each file of the checkout and the cache to the job uid and back to root (the ownership walks): about 0.35 s for each job on EFS, and about 19 s for each run of a large TypeScript repository.
- Landlock does not control `stat` and `readlink`, so each repository needs a scope gid, a keyed scope name and folder modes (ADR-079 decision 6).

The root cause is the shared container. On 2026-12-06 the CTO dropped the decision-7 proxy design and the per-job namespace design (bubblewrap or nsjail style, "too fragile"). The CTO selected AWS Nitro Sandboxes and decided these points (the gortex lead relayed them; they are not open here):

1. No hard no-network rule. A sandbox may have normal network egress. It gets no secrets, no AWS credentials that reach other repositories, and no route to the internals of codesearch or the backend, or to IMDS.
2. One sandbox for each index run of a repository, with all its languages. A slightly higher start time is fine.
3. Capacity is instances, autoscaled.
4. AWS (hosted and the CDK self-host): Nitro Sandboxes. Docker self-host (Compose): one Docker container for each index run.

### What Nitro gives (AWS docs, read 2026-12-06)

- An ECS task with `trustedExecutionConfiguration.isolationMode: ISOLATED_SANDBOX` runs in its own lightweight VM with its own kernel, on ECS Managed Instances only (a capacity provider with `nitroEnclavesEnabled: true`). The VM has its own process list, network stack, mounts and `/dev/shm`.
- The network mode is `awsvpc` only: each task gets its own ENI. There is no mode with no network interface, and Managed Instances refuses a public IP ("Assign public IP is not supported for this launch type").
- The sandbox serves its own surrogates for instance metadata and task credentials. With no task role, it gives no credentials.
- Each task gets 20 GiB of ephemeral storage. The image cache holds for each task definition.
- "There is no additional fee for isolated and confidential tasks": the cost is EC2 plus the ECS Managed Instances management fee.

### The probe (2026-12-06, the self-host sandbox account, us-west-2)

The probe ran the production indexer code path in an isolated sandbox: one task definition (2 vCPU, 6 GiB, the six production capabilities, no task role), the public codesearch image (1,485 MB compressed), and all 10 languages of this public repository at c4b35227c. Raw data and method: `~/projects/lead-notes/scip-coverage/nitro-probe/README.md` (private notes; not in this repository).

| Measure | Result |
| --- | --- |
| Task created to the first instruction, new instance (m8g.xlarge) | 128.9 s: 30.6 s to the pull, 50.2 s pull, 48.5 s sandbox start, 0.3 s |
| The same, instance up and image cached | 28.4 s (m6g: 27.1 s) |
| Index time of all languages, m8g.xlarge (Graviton4) | 61.2 s and 57.6 s alone; 69.1 s and 69.7 s with two runs on one instance |
| Index time, m6g.xlarge (Graviton2) | 102.2 s and 104.1 s |
| For comparison | one Docker container on a developer Mac: 40.1 s; production today (detect to merge, p50 of 16 runs): 103.6 s |
| Disk | 21.35 GB; peak use 0.83 to 1.02 GB |

The traps ran inside the isolated task, in a subnet whose NACL drops the VPC CIDR both ways, with a security group that allows egress only on 443 (and 8443 for one trap):

| Try | Result |
| --- | --- |
| IMDS v1 and v2: token, root, role path, identity document, user data | timeout |
| ECS credentials endpoint (no task role) | HTTP 404 |
| AWS credentials in the env or in config files | none |
| ECS task metadata v4 | HTTP 200: cluster, task ARN, family, limits; no secret |
| The parent instance: 22, 51678, 51679, 2375, 2376, 10250 | timeout |
| A peer task that serves the VPC, on 8443 (the security group allows it, so only the NACL blocks it) and 8080 | timeout |
| The VPC gateway; the internet (no NAT in the probe) | timeout |
| Control: the same peer from a subnet with no probe NACL | both ports reachable |

## Decision

### 1. What stays trusted

The codesearch query server (the Bun server) and the git broker in it stay trusted, as in ADR-079 decision 4. They never run repository code. Only the index run runs repository code (build scripts, tsconfig plugins, Cargo build scripts), and it runs in the sandbox of decision 2.

### 2. One isolated sandbox for each index run

- **The unit** is one index run of one repository at one commit: each SCIP indexer of each detected language and `zoekt-index`, one after the other, in one task. No other repository and no other run shares the sandbox.
- **AWS (hosted and the CDK self-host):** an ECS task with `isolationMode: ISOLATED_SANDBOX`, on an ECS Managed Instances capacity provider with `nitroEnclavesEnabled: true`, Graviton m8g instances (in the probe, 1.7 times the speed of m6g), autoscaled (decision 6). The task definition has **no task role**. Its execution role pulls the image and writes logs only. The task has 2 vCPU and 6 GiB (the largest SCIP job of the last week: 4,951 MB RSS), and two tasks fit on an m8g.xlarge.
- **Data in and out:** the broker makes the checkout tarball from the commit (no `.git`, no hooks) and puts it in S3. It passes one presigned GET URL for a config object to the task. The config object holds the presigned GET URL of the tarball and the presigned PUT URLs of the shards and the run report. Run-task overrides hold at most 8,192 characters, and one presigned URL with a session token is about 1.5 KB. Each URL is for one object, uses the regional S3 host, and ends with the run deadline. (The S3 gateway endpoint routes only the regional addresses: a URL on the global host timed out in the probe.) The task has no S3 rights.
- **The output is untrusted data.** The broker reads the returned shard tarball with a strict reader: only regular files with the expected names, a size limit for each file and for the whole tarball, and no link. It checks each Zoekt shard (the repository id and name in its metadata) as ADR-079 decision 4 does today.
- **No cache between runs.** The sandbox starts empty. The probe numbers include empty Go and Rust caches. A later ADR can add a cache tarball for each repository through the same S3 path.
- **The indexers keep their offline settings** (ADR-079 decision 5 and the offline Go and Rust env). This ADR does not change the no-download rule of the CTO. The egress of option A (decision 3) serves the runner, not a dependency download.

### 3. The network of a run

- **The task subnet** has its own NACL that drops the VPC CIDR in both directions. A NACL acts at the subnet edge, and the parent instance, the other tasks and the internal services are in other subnets. The probe proved it: a peer that the task security group allows (8443) was reachable without the NACL and not with it.
- **The task security group** has no inbound rule, and egress only on 443.
- **The instance security group** has no inbound rule. The parent instance answered no port in the probe.
- **IMDS and the ECS endpoints:** link-local traffic does not go through a security group or a NACL, and the sandbox serves its own surrogates there. With no task role, the credentials endpoint gives 404, and IMDS gave nothing. The task metadata endpoint gives the cluster and the task ARN. This is accepted (no secret).
- **The image pull is on the instance path, not the task path.** The instance is in its own subnet, and it pulls the image over its own network. The probe proved the split: the task had no route out of the VPC, and the instance still pulled the image from GHCR.
- **Three options for the CTO.** The prices are network costs alone, one AZ, USD a month at the expected use (see the cost section):

  | Option | The task subnet | The instance | Network cost | Probed |
  | --- | --- | --- | --- | --- |
  | **A. NAT egress** | 0.0.0.0/0 to a NAT gateway ($0.045 an hour and $0.045 a GB). Logs reach CloudWatch through the NAT, and a run can reach any HTTPS host (CTO decision 1). | A public IPv4 ($0.005 an hour) for the image pull | 35.24 | The NAT path: no. The rest: yes. |
  | **B1. No task egress** | No default route. Only the S3 gateway endpoint (free) and a CloudWatch Logs interface endpoint in the task subnet (an endpoint ENI in the same subnet does not cross the NACL). | A public IPv4; it pulls the image from GHCR | 9.61 | Yes, except the Logs endpoint |
  | **B2. Fully private** | As B1 | No IPv4. A copy of the image in ECR, and six interface endpoints: `ecr.api`, `ecr.dkr`, `ecs`, `ecs-agent`, `ecs-telemetry`, `logs`. The ECR layers come through the S3 gateway endpoint. | 44.26 | No [ASSUMED 3] |

- Under A, if the instances also go behind the NAT (no IPv4), each new instance pulls the 1.485 GB image through it: $30.76 a month more.
- Under B1 and B2, no log event leaves the sandbox without the Logs endpoint (probed: the log stream is made, but it stays empty).
- B1 costs the least, and its tasks have no path to the internet. B2 also removes the public IPv4 of the trusted instance, for $34.65 a month more.

### 4. Docker Compose self-host

- One Docker container for each index run, with the same runner and the same in and out files. Compose has no S3: the run gets a run folder of its own (the checkout tarball in, the shards out), and no other mount.
- The container gets the six production capabilities, no Docker socket, no host network and no `--privileged`.
- **The network:** a dedicated bridge network for the run containers, with a `DOCKER-USER` rule that drops traffic to the Docker host and to the other Compose networks. A plain container on the default bridge reaches the host (probed: TCP 22 on the gateway was open). Or, when the operator selects it, `--network none`.
- codesearch starts the container through a narrow runner: create, start, wait and remove of the index image with fixed options. codesearch does not get the Docker socket itself.
- The probe ran the same index run as one container on a developer Mac: 369 ms from `docker run` to the first instruction, 41.9 s in all.

### 5. The CDK moves codesearch off Fargate

Isolated tasks run only on ECS Managed Instances. The CDK self-host runs the index runs on a Managed Instances capacity provider and leaves Fargate for them. The query server runs all day, so on Managed Instances it would keep one instance up all month ($146.77). It stays a normal task on Fargate, with a smaller size (0.25 vCPU and 2 GB for small, 0.5 vCPU and 4 GB for medium), because it no longer runs indexer jobs. The cost section prices this shape.

### 6. Capacity: a warm floor or scale to zero

- A new instance adds about 100 s to the first run (128.9 s against 28.4 s warm, m8g.xlarge). The capacity provider ends an idle instance after `infrastructureOptimization.scaleInAfter`.
- **Scale to zero:** the lowest cost. Each first run after a quiet period waits about 2 minutes more.
- **A warm floor of one m8g.xlarge:** $146.77 a month on demand, plus the network ($0.17952 EC2 and $0.02154 management fee an hour). It holds two runs at once with no cold join.
- The CTO selects one for hosted. The CDK default is scale to zero, with a setting for a warm floor.

### 7. What this ADR deletes from ADR-079

The build removes each item and its tests when the runtime of decision 2 or 4 is live:

- The git lock: no git network command during a job (decision 7, `networkOrJob`, `withSandboxJob`). A clone never waits for an index run again.
- The argv rule: no tenant data in the argv of a child (decision 7, `childArgv`). A run sees no process of the broker.
- The socket ban of the seccomp filter (decision 5). C# can come back in the sandbox (its MSBuild host needs a UNIX socket).
- The `/dev/shm` scratch grant, its memory count, its inode limit, and the memfd deny (CTX-1928). Each run has its own `/dev/shm` and its own memory limit.
- The ownership walks (`chown-tree`, `recover`) and the write classes of the indexers.
- The scope gids, the scope names and the scope key (decision 6), and the folder modes that close `stat` and `readlink`.
- The job uid pool and the reaper with its uid trick (decision 2). The end of the task ends each process of the run.
- Landlock as the boundary, its ABI minimum and the start self-test (decisions 2, 3 and 8).
- The symlink scan (decision 10).
- With no job in the query server container, the volume lock and the recovery at start lose their reason. The build removes them, unless the query server itself still needs one task for each volume.

### 8. What stays

- **The git hardening of the broker** (ADR-079 decision 4, `brokerGitEnv`): explicit `GIT_DIR`, hooks off, `core.fsmonitor` off, only HTTP and HTTPS, the env allow-list, and the commondir rewrite of each worktree.
- **The token and organization checks** of each route ([ADR-080](ADR-080-codesearch-tokens-signed-with-an-ed25519-key.md)), and the repository and Workspace checks of each request.
- **The contained reads** of the query server (`paths.ts`): each read of a checkout or a shard resolves inside its repository, with `O_NOFOLLOW` and `fstat`.
- **The time limits:** the wall-clock limit of each SCIP indexer (CTX-1920) inside the run, and a deadline for the whole task. After the deadline, the broker stops the task, and the run is a skip with the reason `timeout`.
- **The no-download rule** and the clean skips of each indexer (ADR-079 decision 5).

### 9. The migration order

1. **Hosted** first: one capacity provider, the task definition, the subnet with its NACL, the S3 gateway endpoint, the network option of decision 3, and the broker path behind a setting of the deploy. Then the index runs of all organizations move, and the in-container path is removed.
2. **The CDK self-host:** the Managed Instances cluster, the query server off Fargate, and the same task definition.
3. **Docker Compose:** the run container and its network rule.

Each step ships the traps of decision 10 for its runtime before any organization moves.

### 10. The acceptance tests

For each runtime, in the release test of that runtime: the traps of the probe table above (IMDS, the credentials endpoint, AWS credentials, the parent ports, a peer service of the VPC, the gateway), each with its control, and:

- the repository-code traps of ADR-079 decision 9 (a build script, a tsconfig plugin, a Cargo build script) run in the sandbox and reach nothing of another repository;
- a run cannot read the broker env, the argv of git, or a file of another run;
- the broker refuses a returned tarball with a link, an unexpected name or too many bytes;
- the index of a run is the same as today on the fixture repositories.

### 11. Later: the agent sandboxes

The same platform can run the agent sandboxes: one isolated task for each agent session, on its own capacity provider and cluster, with its own subnet, NACL and security group. These points are open for that ADR:

- A warm start of 28 s is too slow for each tool call, so a session keeps its task.
- The egress policy of a session.
- Its workspace storage: EFS works in an isolated sandbox, and the sandbox does the NFS mount and the TLS.
- Its credentials: a task role with only the rights of the session.

## Cost

From the cost model of 200d6c13, rerun with the probe numbers (`nitro-probe/cost/model-output.md` and its README, private notes). The basis:

- us-west-2, on demand, prices from the AWS Price List API on 2026-12-06. m8g.xlarge: $0.17952 an hour EC2 and $0.02154 an hour Managed Instances fee. Two runs on each instance.
- The production use of 2026-11-29 to 2026-12-05: 1,113 index runs, 338 of them with SCIP jobs, 51 to 252 runs a day.
- A warm start of 28 s, a cold start of 129 s, and an index time of 61 s (the probe).

**Nitro, hosted** (USD a month; each option column is the total with its network cost):

| Scenario | Instance hours | Compute: EC2, fee, EBS, S3 | Total A: NAT | Total B1: no task egress | Total B2: fully private |
| --- | --- | --- | --- | --- | --- |
| Low: the 2 quiet days, up 9 hours a day | 284 | 58.15 | 92.51 | 66.88 | 102.41 |
| Expected: the measured week, up 14.6 hours a day, 15 cold starts a day | 459 | 94.08 | 129.32 | 103.69 | 138.34 |
| Peak: one instance warm all day, a second one 4 hours a day, the peak day each day | 852 | 174.39 | 211.59 | 185.96 | 218.64 |

**The totals with the query server** (USD a month):

| Shape | Low | Expected | Peak |
| --- | --- | --- | --- |
| Today, hosted: the codesearch share of the shared r7g.large, 150 GB gp3, S3 | | 61.16 | |
| The query server alone after the move: an r7g.medium share, 50 GB gp3, S3 | | 19.05 | |
| Nitro and the query server, A | 111.56 | 148.37 | 230.64 |
| Nitro and the query server, B1 | 85.93 | 122.74 | 205.01 |
| Nitro and the query server, B2 | 121.46 | 157.39 | 237.69 |
| Self-host CDK small: Fargate and EFS today → a smaller Fargate query server and Managed Instances | | 33.75 → 44.33 | |
| Self-host CDK medium: the same | | 70.51 → 103.88 | |

- **The idle tail is most of the cost.** The pure run time (warm start and index, one run on each instance, no idle tail) is 119 instance hours: $24.03 a month. A warm floor of one m8g.xlarge is $146.77 a month, plus the network.
- **The query server line at $19.05** needs the shared host to shrink from r7g.large to r7g.medium. ClickHouse and codesearch then share 1 vCPU. On the same r7g.large, the line is $51.52.
- **Self-host:** the index runs use one m8g.xlarge 4 hours a day (small) or 10 hours a day (medium). The self-host VPC already has one NAT gateway, so option A adds no NAT hours there.

**The three assumptions that remain** (marked `[ASSUMED]` in the model):

1. **[ASSUMED 1] A 15-minute idle tail** after each run sets the instance hours, the largest term. The probe did not measure how fast Managed Instances ends an idle instance (`scaleInAfter`, decision 6).
2. **[ASSUMED 2] 30 GB of gp3 for each instance** while it runs. The probe did not measure the volumes of a Managed Instances instance.
3. **[ASSUMED 3] The endpoint set of B2** is the set that AWS lists for ECS in private subnets. The probe did not test B2.

The model has smaller inputs that change a total by less than $1 a month (1 GB of logs and 1 GB of task egress a month, the S3 requests) and the sizes of the query server and of self-host. The cost README lists them.

## Consequences

- No index run shares a kernel, a process list, a network or a disk with another run, of the same or of another organization. The rules that guarded the shared container go.
- Clones never wait for an index job. The 429 stall of 2026-12-05 cannot happen again in this form.
- C# can index again (the socket ban goes).
- Each run starts in 28 s warm or about 129 s cold, instead of at once. With m8g, a whole run is still faster than production today (about 60 s against 104 s p50).
- Go and Rust start with an empty cache in each run.
- Hosted pays for idle instances or for cold starts (decision 6), and for the network option of decision 3. At the expected use, hosted codesearch costs $123 to $157 a month with the query server, against $61 today.
- Each runtime has its own runner path: an ECS task on AWS, a container on Compose. The runner and the in and out format are the same.
- **Residue:** ECS makes an EC2 instant fleet for each instance that it starts. The records stay `active` after the instances end, and the account cannot delete them (an explicit deny on `ec2:TerminateInstances` for managed instances). They hold no capacity and cost nothing.

## Open points for the gortex lead

- **ast-grep structural search** runs at request time, and a warm sandbox start (28 s) is too slow for a request. Proposal: it stays in the query server on the kept checkout, with no symlink follow and the contained reads of decision 8, because it runs no repository code. The Security review decides.
- **The run deadline** for the whole task, and the setting of `scaleInAfter`.

## Rejected options

- **A loopback git proxy, so that the lock can go (the decision-7 design, 2026-12-05).** The CTO called it over-engineering: it removes one shared part, not the shared container.
- **Per-job namespaces with bubblewrap or nsjail on EC2.** The CTO considered them too fragile. A new `/proc` in a container also needs unmasked `/proc` paths, and an ECS task definition cannot set a seccomp profile or `systempaths`.
- **An AgentCore microVM for each run, or a container for each run on an index host (the first ADR-081 draft, 2026-12-05).** Replaced by one platform for hosted and the CDK, with the isolation of a VM and capacity as instances.
- **The confidential mode (`CONFIDENTIAL_SANDBOX`).** It protects the run from the parent instance, which is ours and trusted. It needs an attestation policy and gives nothing here.
