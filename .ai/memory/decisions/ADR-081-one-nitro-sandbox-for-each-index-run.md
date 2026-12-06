# ADR-081: One Nitro sandbox for each index run

**Status:** Accepted 2026-12-06 | **Date:** 2026-12-06 | **Tags:** codesearch, scip, zoekt, security, sandbox, nitro, ecs, self-host

Ticket: [CTX-1937](https://linear.app/ctxpipe/issue/CTX-1937). Epic: [CTX-1858](https://linear.app/ctxpipe/issue/CTX-1858). Supersedes in part [ADR-079](ADR-079-a-sandbox-for-each-workspace-around-its-checkouts.md): this ADR replaces its job wrapper and its broker lock (decisions 2, 3, 5 to 8 and 10).

## Context

### The problem with one shared container

ADR-079 runs each indexer job in the codesearch container, under a job uid, Landlock and a seccomp filter. All jobs of all organizations share that container: its process list (`/proc`), its network namespace, its mount view, `/dev/shm`, and the data volume. Each shared part needed its own rule, and each rule has a cost:

- git gives the remote URL to its HTTPS helper in argv, and each process can read each argv. So no git network command runs while a job runs (ADR-079 decision 7). On 2026-12-05, one long Go job held each clone of each organization for 1,280 s, and the pipelines answered 4,993 requests with HTTP 429 in that hour.
- A job cannot get a socket (the seccomp ban), so C# cannot index: its MSBuild host needs a UNIX socket.
- `/dev/shm` is shared, so scip-clang needed a scratch grant with its own memory count, an inode limit, a check of the folder mode and a reaper rule (CTX-1928). An unmapped memfd escapes the memory count, so no job can make one.
- Before and after each job, the broker gives each file of the checkout and the cache to the job uid and back to root (the ownership walks): about 0.35 s for each job on EFS, and about 19 s for each run of a large TypeScript repository.
- Landlock does not control `stat` and `readlink`, so each repository needs a scope gid, a keyed scope name and folder modes (ADR-079 decision 6).

The root cause is the shared container. On 2026-12-06 the CTO dropped the decision-7 proxy design and the per-job namespace design (bubblewrap or nsjail style, "too fragile"). The CTO selected AWS Nitro Sandboxes and decided these points:

1. No hard no-network rule. A sandbox may have normal network egress. It gets no secrets, no AWS credentials that reach other repositories, and no route to the internals of codesearch or the backend, or to IMDS.
2. One sandbox for each index run of a repository, with all its languages. A slightly higher start time is fine.
3. Capacity is instances, autoscaled.
4. AWS (hosted and the CDK self-host): Nitro Sandboxes. Docker self-host (Compose): one Docker container for each index run.

When the CTO accepted this ADR (2026-12-06), the CTO decided four more points:

5. The network goes out through the NAT instance that hosted already has, with no NAT gateway and no CloudWatch Logs endpoint. Telemetry goes over OTLP to ClickStack, as for each other service.
6. Git stays out of the sandbox. The package managers stay offline by default (the CTO's decision of 2026-12-01). Downloads are a separate option for a later decision.
7. Capacity is one small instance that is always on, plus autoscaled m8g.xlarge instances above it.
8. In the CDK, the query server stays on Fargate. Only the index runs leave Fargate.

### What Nitro gives (AWS docs, read 2026-12-06)

- An ECS task with `trustedExecutionConfiguration.isolationMode: ISOLATED_SANDBOX` runs in its own lightweight VM with its own kernel, on ECS Managed Instances only (a capacity provider with `nitroEnclavesEnabled: true`). The VM has its own process list, network stack, mounts and `/dev/shm`.
- The network mode is `awsvpc` only: each task gets its own ENI. There is no mode with no network interface, and Managed Instances refuses a public IP ("Assign public IP is not supported for this launch type").
- The sandbox serves its own surrogates for instance metadata and task credentials. With no task role, it gives no credentials.
- Each task gets 20 GiB of ephemeral storage. The image cache holds for each task definition.
- "There is no additional fee for isolated and confidential tasks": the cost is EC2 plus the ECS Managed Instances management fee.
- The parent keeps its first core: "Without CPU overcommit, the vCPUs of all Nitro Sandboxes together can't exceed the vCPUs of the parent instance, minus the vCPUs of its first core" ([Isolate workloads with AWS Nitro Sandboxes](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/amazon-ec2-nitro-sandboxes.html)). The `.medium` sizes of the Graviton families are not supported.
- A 2 vCPU, 8 GiB task "has a total memory footprint of about 8.7 GiB on the instance" ([ECS considerations and limitations](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ict-considerations-and-limitations.html)).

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

The probe also showed that the image pull is on the instance path, not the task path: the task had no route out of the VPC, and the instance still pulled the image.

## Decision

### 1. What stays trusted

The codesearch query server (the Bun server) and the git broker in it stay trusted, as in ADR-079 decision 4. They never run repository code. Only the index run runs repository code (build scripts, tsconfig plugins, Cargo build scripts), and it runs in the sandbox of decision 2. Git never runs in the sandbox: the broker makes the checkout tarball.

### 2. One isolated sandbox for each index run

- **The unit** is one index run of one repository at one commit: each SCIP indexer of each detected language and `zoekt-index`, one after the other, in one task. No other repository and no other run shares the sandbox.
- **AWS (hosted and the CDK self-host):** an ECS task with `isolationMode: ISOLATED_SANDBOX`, on an ECS Managed Instances capacity provider with `nitroEnclavesEnabled: true`, on Graviton instances (decision 6). The task definition has **no task role**. Its execution role only pulls the image: the task has no `awslogs` driver. The task has 2 vCPU and 6 GiB (the largest SCIP job of the last week: 4,951 MB RSS). The image is the codesearch image, with the runner as its command.
- **Data in and out:** the broker makes the checkout tarball from the commit (no `.git`, no hooks) and puts it in S3. It passes one presigned GET URL for a config object to the task. The config object holds the presigned GET URL of the tarball, the presigned PUT URLs of the shards and the run report, and the trace context of the broker. Run-task overrides hold at most 8,192 characters, and one presigned URL with a session token is about 1.5 KB. Each URL is for one object, uses the regional S3 host, and ends with the run deadline. (The S3 gateway endpoint routes only the regional addresses: a URL on the global host timed out in the probe.) The task has no S3 rights.
- **The output is untrusted data.** The broker reads the returned shard tarball with a strict reader: only regular files with the expected names, a size limit for each file and for the whole tarball, and no link. It checks each Zoekt shard (the repository id and name in its metadata) as ADR-079 decision 4 does today.
- **No cache between runs.** The sandbox starts empty. The probe numbers include empty Go and Rust caches. A later ADR can add a cache tarball for each repository through the same S3 path.
- **The indexers stay offline** (ADR-079 decision 5 and the offline Go and Rust env). The egress of decision 3 does not change this. Downloads are the separate option of decision 11.

### 3. The network of a run (hosted)

- **The task subnet** is a new subnet of the hosted VPC, in the zone of the NAT instance (`Network.natAzId` in `machines/hosted`, factory repo). Its route table sends `0.0.0.0/0` to the NAT instance (a t4g.nano that Agent Vault and AgentCore already use) and the S3 prefix list to the existing S3 gateway endpoint. The NAT instance adds the task subnet to the CIDRs that may go out. No NAT gateway, no Logs endpoint, no public IPv4.
- **Its NACL** drops the VPC CIDR in both directions, after one allow rule for the OTLP intake below (the collector address and port, and the return traffic). A NACL acts at the subnet edge, and the parent instance, the other tasks and the internal services are in other subnets. The probe proved it: a peer that the task security group allows (8443) was reachable without the NACL and not with it. Traffic to the internet goes through the NAT instance, but its destination is outside the VPC CIDR, so the NACL allows it. The private address of the NAT instance itself stays blocked.
- **The task security group** has no inbound rule. Egress: 443 to anywhere (S3 and the internet), and the OTLP intake port to the collector only.
- **The instance security group** has no inbound rule. The parent instance answered no port in the probe. The instances pull the codesearch image from the hosted ECR through the existing `ecr.api` and `ecr.dkr` endpoints and the S3 gateway endpoint, and they reach the ECS control plane through the NAT instance.
- **IMDS and the ECS endpoints:** link-local traffic does not go through a security group or a NACL, and the sandbox serves its own surrogates there. With no task role, the credentials endpoint gives 404, and IMDS gave nothing. The task metadata endpoint gives the cluster and the task ARN. This is accepted (no secret).
- **Telemetry goes over OTLP, through an intake of its own.** The runner exports its spans and logs to the ClickStack collector host (`collector.observability.internal`) that the other services use. Repository code runs in the same VM as the runner and can send any OTLP record to that port. So the runs get their own port and pipeline on the collector host, as the previews do (port 4513): the pipeline has its own limits, sets `ctxpipe.source=index-sandbox` on each record, and keeps only the service name and environment that the broker gave the run. The collector security group admits the task subnet on that port only.
- **S3:** the policy of the existing S3 gateway endpoint gets the bucket of the index runs. The presigned URLs carry the rights of the broker for one object each.
- **The self-host CDK** uses the NAT gateway of its own VPC (`natGateways: 1`), with the same NACL and security group rules. The runner exports OTLP to the endpoint that the operator sets for the other services, or to none.

### 4. Docker Compose self-host

- One Docker container for each index run, with the same runner and the same in and out files. Compose has no S3: the run gets a run folder of its own (the checkout tarball in, the shards out), and no other mount.
- The container gets the six production capabilities, no Docker socket, no host network and no `--privileged`.
- **The network:** a dedicated bridge network for the run containers, with a `DOCKER-USER` rule that drops traffic to the Docker host and to the other Compose networks. A plain container on the default bridge reaches the host (probed: TCP 22 on the gateway was open). Or, when the operator selects it, `--network none`.
- codesearch starts the container through a narrow runner: create, start, wait and remove of the index image with fixed options. codesearch does not get the Docker socket itself.
- The probe ran the same index run as one container on a developer Mac: 369 ms from `docker run` to the first instruction, 41.9 s in all.

### 5. The CDK: only the index runs leave Fargate

The query server stays on Fargate. Only the index runs move off Fargate, to a Managed Instances capacity provider, because isolated tasks run only there. The query server no longer runs indexer jobs, so it gets a smaller size: 0.25 vCPU and 2 GB for small, 0.5 vCPU and 4 GB for medium. On Managed Instances, it would keep one instance up all month ($146.77).

### 6. Capacity: one instance always on, autoscaling above it

- **The always-on instance is one m8g.xlarge** (4 vCPU, 16 GiB, $146.77 a month on demand). It takes the runs first and holds two runs at once with no cold start.
- **Why not a smaller type.** The parent keeps its first core, and Graviton has one thread per core, so the pool of a 4 vCPU parent has 3 vCPU. A `.large` parent (2 vCPU) has 1 vCPU in its pool and cannot hold a 2 vCPU sandbox; `.medium` is not supported. So the smallest Graviton parent is an `.xlarge`. Of those, c8g.xlarge (4 vCPU, 8 GiB, $130.42 a month) is the smallest. It holds one 6 GiB sandbox (about 6.7 GiB of the pool) only if the parent needs less than 1.3 GiB, which nobody measured. It also holds one run, not two. In the replay of the measured week (cost section), a c8g.xlarge floor costs $44 a month more at the expected use than an m8g.xlarge floor, and four times as many runs wait for a new instance (17.3% against 4.2%). So the floor is m8g.xlarge.
- **Above the floor,** the capacity provider starts more m8g.xlarge instances when a run finds no free slot. A new instance takes about 129 s to the first instruction (28 s warm). The provider ends an idle one after `infrastructureOptimization.scaleInAfter` (the cost uses 15 minutes, [ASSUMED 1]).
- **The self-host CDK** scales to zero by default, with a setting for one always-on instance.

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

1. **Hosted** first: the capacity provider and its always-on instance, the task definition, the task subnet with its route through the NAT instance, its NACL and security groups, the OTLP intake, and the broker path behind a setting of the deploy. Then the index runs of all organizations move, the deletions of decision 7 follow, and the in-container path goes.
2. **The CDK self-host:** the Managed Instances capacity provider for the index runs, the same task definition, and the smaller Fargate query server.
3. **Docker Compose:** the run container and its network rule.

Each step ships the traps of decision 10 for its runtime before any organization moves. Two independent security audits of the hosted path run before production.

### 10. The acceptance tests

For each runtime, in the release test of that runtime: the traps of the probe table above (IMDS, the credentials endpoint, AWS credentials, the parent ports, a peer service of the VPC, the gateway), each with its control, and:

- from the sandbox, the private address of the NAT instance, the collector ports other than the intake port, and a service of the app subnets give a timeout, and the internet through the NAT instance answers (CTO decision 1);
- a record that the sandbox sends to the intake with another service name or environment arrives with `ctxpipe.source=index-sandbox` and the run's own names;
- the repository-code traps of ADR-079 decision 9 (a build script, a tsconfig plugin, a Cargo build script) run in the sandbox and reach nothing of another repository;
- a run cannot read the broker env, the argv of git, or a file of another run;
- the broker refuses a returned tarball with a link, an unexpected name or too many bytes;
- the index of a run is the same as today on the fixture repositories.

### 11. A separate option, not decided: dependency downloads

The default stays offline. This option is for a later decision of the CTO. Nothing builds it now.

- **What it is:** the package managers of a run download dependencies through the NAT instance. A stricter form sends them only through the allow-list proxy of Agent Vault, so that a run reaches the registries (Maven Central, the Gradle plugin portal, Packagist, the Go module proxy, crates.io, npm) and nothing else.
- **What it fixes:** Java and Kotlin, which give no index today (`build_failed`); PHP (`no_vendor`); and fuller references for Go and Rust, which lose 0 to 20% of their references offline (ADR-079, the accepted cost of no download).
- **What it costs:**
  - Run time: each run downloads its dependencies again, because no cache stays between runs. A Maven or Gradle project often needs some hundreds of MB. Nobody measured it.
  - Volume: hosted pays no fee for data in. The NAT instance is a t4g.nano with a low base bandwidth and burst credits, so many downloads at once can make it slow for Agent Vault and AgentCore too. A larger NAT instance or a cache for each repository can follow.
  - Risk: the install code of a third-party package then runs next to the checkout of the tenant, with a path out. The Agent Vault allow-list limits where it can send data.

### 12. Later: the agent sandboxes

The same platform can run the agent sandboxes: one isolated task for each agent session, on its own capacity provider and cluster, with its own subnet, NACL and security group. These points are open for that ADR:

- A warm start of 28 s is too slow for each tool call, so a session keeps its task.
- The egress policy of a session.
- Its workspace storage: EFS works in an isolated sandbox, and the sandbox does the NFS mount and the TLS.
- Its credentials: a task role with only the rights of the session.

## Cost

The basis:

- us-west-2, on demand. m8g.xlarge: $0.17952 an hour EC2 and $0.02154 an hour Managed Instances fee (AWS Price List API, 2026-12-06). c8g.xlarge: $0.15952 an hour EC2 (a third-party price list, 2026-12-06) and a 12% fee.
- A replay of the 1,113 index runs of 2026-11-29 to 2026-12-05 (production traces), against the capacity of decision 6. Each run holds one slot for the 28 s warm start and its wall time of today, which includes the waits of today (an upper bound). A run that finds no free slot starts an m8g.xlarge, which is ready 129 s later. Method and data: `nitro-probe/cost-accept/` (private notes).
- The network adds no NAT hours and no endpoint hours: the NAT instance and the ECR endpoints exist. Each new instance pulls the 1.485 GB image through the ECR endpoint ($0.01 a GB). 1 GB a month goes out to the internet ($0.09 a GB). OTLP to the collector stays in the zone.
- The other parts come from the cost model of 200d6c13 (`nitro-probe/cost/`, private notes).

**Nitro, hosted, with the m8g.xlarge floor** (USD a month):

| Scenario | Runs a month | Floor | Overflow instance hours | Overflow | EBS, S3, image pull, egress | Nitro total | With the query server |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Low: the 2 quiet days, each day | 1,658 | 146.77 | 0 | 0.00 | 2.68 | 149.45 | 168.50 |
| Expected: the measured week | 4,836 | 146.77 | 73.6 | 14.81 | 6.02 | 167.60 | 186.65 |
| Peak: the peak day, each day | 7,665 | 146.77 | 135.0 | 27.15 | 9.45 | 183.37 | 202.42 |

- At the expected use, 4.2% of the runs wait for a new instance (at most 129 s). At the low use, none waits.
- At the probe speed (each run 0.59 times its time of today), the expected total is $163.79. With a 5-minute idle tail, it is $159.66.
- With a c8g.xlarge floor (one run at a time): $141.55, $211.84 and $282.03 for low, expected and peak.

**The totals** (USD a month):

| Shape | Low | Expected | Peak |
| --- | --- | --- | --- |
| Today, hosted: the codesearch share of the shared r7g.large, 150 GB gp3, S3 | | 61.16 | |
| The query server alone after the move: an r7g.medium share, 50 GB gp3, S3 | | 19.05 | |
| Hosted after the move: Nitro and the query server | 168.50 | 186.65 | 202.42 |
| Self-host CDK small: Fargate and EFS today → a smaller Fargate query server and Managed Instances | | 33.75 → 44.33 | |
| Self-host CDK medium: the same | | 70.51 → 103.88 | |

- **The always-on instance is most of the cost.** The pure run time (warm start and index, one run on each instance, no idle tail) is $24.03 a month.
- **The query server line at $19.05** needs the shared host to shrink from r7g.large to r7g.medium. ClickHouse and codesearch then share 1 vCPU. On the same r7g.large, the line is $51.52.
- **Self-host** scales to zero: the index runs use one m8g.xlarge 4 hours a day (small) or 10 hours a day (medium). Its VPC already has one NAT gateway, so the network adds no NAT hours.

**The three assumptions that remain:**

1. **[ASSUMED 1] A 15-minute idle tail** of each instance above the floor. The probe did not measure how fast Managed Instances ends an idle instance (`scaleInAfter`).
2. **[ASSUMED 2] 30 GB of gp3 for each instance** while it runs. The probe did not measure the volumes of a Managed Instances instance.
3. **[ASSUMED 3] A run holds its slot for its wall time of today** plus 28 s. The time of today includes waits for a pipeline or the SCIP slot. The probe speed gives $3.81 a month less at the expected use.

The smaller inputs (1 GB of egress a month, the S3 requests) change a total by less than $1 a month.

## Consequences

- No index run shares a kernel, a process list, a network or a disk with another run, of the same or of another organization. The rules that guarded the shared container go.
- Clones never wait for an index job. The 429 stall of 2026-12-05 cannot happen again in this form.
- C# can index again (the socket ban goes).
- Each run starts in 28 s on a warm instance, instead of at once. With m8g, a whole run is still faster than production today (about 60 s against 104 s p50). About 4% of runs wait about 2 minutes more for a new instance.
- Go and Rust start with an empty cache in each run.
- Hosted codesearch costs about $187 a month at the expected use, against $61 today. The always-on instance is most of the difference.
- The runs share the NAT instance with Agent Vault and AgentCore. Offline runs send little through it.
- Each runtime has its own runner path: an ECS task on AWS, a container on Compose. The runner and the in and out format are the same.
- **Residue:** ECS makes an EC2 instant fleet for each instance that it starts. The records stay `active` after the instances end, and the account cannot delete them (an explicit deny on `ec2:TerminateInstances` for managed instances). They hold no capacity and cost nothing.

## Open points for the build

- **How the floor stays up.** The build confirms how a Managed Instances capacity provider keeps one instance up all the time (a minimum on the provider, or a placeholder task), and that ECS places a run on a free slot of a running instance before it starts a new one.
- **ast-grep structural search** runs at request time, and a warm sandbox start (28 s) is too slow for a request. It stays in the query server on the kept checkout, with no symlink follow and the contained reads of decision 8, because it runs no repository code. The security audits check it.
- **The run deadline** for the whole task, and the setting of `scaleInAfter`.

## Rejected options

- **A loopback git proxy, so that the lock can go (the decision-7 design, 2026-12-05).** The CTO called it over-engineering: it removes one shared part, not the shared container.
- **Per-job namespaces with bubblewrap or nsjail on EC2.** The CTO considered them too fragile. A new `/proc` in a container also needs unmasked `/proc` paths, and an ECS task definition cannot set a seccomp profile or `systempaths`.
- **An AgentCore microVM for each run, or a container for each run on an index host (the first ADR-081 draft, 2026-12-05).** Replaced by one platform for hosted and the CDK, with the isolation of a VM and capacity as instances.
- **The confidential mode (`CONFIDENTIAL_SANDBOX`).** It protects the run from the parent instance, which is ours and trusted. It needs an attestation policy and gives nothing here.
- **A NAT gateway, a CloudWatch Logs endpoint, or a fully private network with six new endpoints (the draft options A, B1 and B2).** The CTO selected the NAT instance and OTLP: they exist, and they cost no new hours.
- **Scale to zero for hosted.** The CTO selected one instance that is always on, so that most runs start warm.
