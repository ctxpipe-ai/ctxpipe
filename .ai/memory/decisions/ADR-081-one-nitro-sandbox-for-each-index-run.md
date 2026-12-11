# ADR-081: One Nitro sandbox for each index run

**Status:** Accepted 2026-12-06 (amended 2026-12-06, [CTX-1949](https://linear.app/ctxpipe/issue/CTX-1949): the CTO drops the CloudTrail denies; no bucket policy on hosted; no OTLP from the sandbox, the broker emits the run report; amended 2026-12-07, [CTX-1952](https://linear.app/ctxpipe/issue/CTX-1952): no DescribeTasks deny, the runs share the task subnet, the decode budget of a SCIP file; amended 2026-12-11: the CTO rejects the dependency downloads of decision 11, the indexers stay offline, and the task subnet has no route to the NAT instance) | **Date:** 2026-12-06 | **Tags:** codesearch, scip, zoekt, security, sandbox, nitro, ecs, self-host

Ticket: [CTX-1937](https://linear.app/ctxpipe/issue/CTX-1937). Epic: [CTX-1858](https://linear.app/ctxpipe/issue/CTX-1858). Evidence (private): [the Nitro probe and the capacity replay](https://linear.app/ctxpipe/document/adr-081-evidence-the-nitro-probe-and-the-capacity-replay-2026-12-06-273df34d779c).

Supersedes in part [ADR-079](ADR-079-a-sandbox-for-each-workspace-around-its-checkouts.md). These parts of ADR-079 go:

- decision 2, except the volume lock;
- decision 3, except the Landlock read grant of the reduced ast-grep wrapper;
- decision 4: only the list of the processes that run in the wrapper (its broker rules stay);
- decision 5: only the seccomp filter of the index jobs (the no-download rule and the clean skips stay);
- decision 6, except the keyed scope names and the scope key;
- decision 7;
- decision 8, except its fail-closed rules for the reduced ast-grep wrapper;
- decision 10.

Decision 8 below keeps the exceptions for ast-grep.

## Context

### The problem with one shared container

ADR-079 runs each indexer job in the codesearch container, under a job uid, Landlock and a seccomp filter. All jobs of all organizations share that container: its process list (`/proc`), its network namespace, its mount view, `/dev/shm`, and the data volume. Each shared part needed its own rule, and each rule has a cost:

- git gives the remote URL to its HTTPS helper in argv, and each process can read each argv. So no git network command runs while a job runs (ADR-079 decision 7). On 2026-12-05, one long Go job held each clone of each organization for 1,280 s. The pipelines answered 4,993 requests with HTTP 429 in that hour.
- A job cannot get a socket (the seccomp ban), so C# cannot index: its MSBuild host needs a UNIX socket.
- `/dev/shm` is shared, so scip-clang needed a scratch grant with its own memory count, an inode limit, a check of the folder mode and a reaper rule ([CTX-1928](https://linear.app/ctxpipe/issue/CTX-1928)). An unmapped memfd escapes the memory count, so no job can make one.
- Before and after each job, the broker gives each file of the checkout and the cache to the job uid and back to root (the ownership walks). This takes about 0.35 s for each job on EFS, and about 19 s for each run of a large TypeScript repository.
- Landlock does not control `stat` and `readlink`, so each repository needs a scope gid, a keyed scope name and folder modes (ADR-079 decision 6).

The root cause is the shared container. On 2026-12-06 the CTO dropped the decision-7 proxy design and the per-job namespace design (bubblewrap or nsjail style, "too fragile"). The CTO selected AWS Nitro Sandboxes and decided these points:

1. No hard no-network rule. A sandbox may have normal network egress. It gets no secrets, no AWS credentials that reach other repositories, and no route to the internals of codesearch or the backend, or to IMDS.
2. One sandbox for each index run of a repository, with all its languages. A slightly higher start time is fine.
3. Capacity is instances, autoscaled.
4. AWS (hosted and the CDK self-host): Nitro Sandboxes. Docker self-host (Compose): one Docker container for each index run.

When the CTO accepted this ADR (2026-12-06), the CTO decided four more points:

5. The task subnet uses no NAT gateway and no CloudWatch Logs endpoint. Its route to the NAT instance that hosted already has was removed on 2026-12-11, because the CTO rejected downloads (decision 11). The NACL and the security group allow only S3. A run sends no telemetry of its own: it returns its timings and outcomes in the run report, and the broker emits them (amended 2026-12-06, see decision 3).
6. Git stays out of the sandbox. The package managers stay offline (the CTO's decision of 2026-12-01). The CTO rejected dependency downloads on 2026-12-11 (decision 11).
7. Capacity is one small instance that is always on, plus autoscaled m8g.xlarge instances above it.
8. In the CDK, the query server stays on Fargate. Only the index runs leave Fargate.

### What Nitro gives (AWS docs, read 2026-12-06)

- An ECS task with `trustedExecutionConfiguration.isolationMode: ISOLATED_SANDBOX` runs in its own lightweight VM with its own kernel, on ECS Managed Instances only (a capacity provider with `nitroEnclavesEnabled: true`). The VM has its own process list, network stack, mounts and `/dev/shm`.
- The network mode is `awsvpc` only: each task gets its own ENI. There is no mode with no network interface. Managed Instances refuses a public IP ("Assign public IP is not supported for this launch type").
- The sandbox serves its own surrogates for instance metadata and task credentials. With no task role, it gives no credentials.
- Each task gets 20 GiB of ephemeral storage. The image cache holds for each task definition.
- "There is no additional fee for isolated and confidential tasks": the cost is EC2 plus the ECS Managed Instances management fee.
- The parent keeps its first core. [Isolate workloads with AWS Nitro Sandboxes](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/amazon-ec2-nitro-sandboxes.html): "Without CPU overcommit, the vCPUs of all Nitro Sandboxes together can't exceed the vCPUs of the parent instance, minus the vCPUs of its first core." The same page excludes the `.medium` sizes of the Graviton families.
- [ECS considerations and limitations](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ict-considerations-and-limitations.html): a 2 vCPU, 8 GiB task "has a total memory footprint of about 8.7 GiB on the instance".

### The probe (2026-12-06, the self-host sandbox account, us-west-2)

The probe ran the production indexer code path in an isolated sandbox. It used one task definition (2 vCPU, 6 GiB, no task role), the public codesearch image (1,485 MB compressed), and all 10 languages of this public repository at c4b35227c. The method, the raw results and each trap are in the private evidence document (header).

| Measure | Result |
| --- | --- |
| Task created to the first instruction, new instance (m8g.xlarge) | 128.9 s: 30.6 s to the pull, 50.2 s pull, 48.5 s sandbox start, 0.3 s |
| The same, instance up and image cached | 28.4 s (m6g: 27.1 s) |
| Index time of all languages, m8g.xlarge (Graviton4) | 61.2 s and 57.6 s alone; 69.1 s and 69.7 s with two runs on one instance |
| Index time, m6g.xlarge (Graviton2) | 102.2 s and 104.1 s |
| For comparison | one Docker container on a developer Mac: 40.1 s; production today (detect to merge, p50 of 16 runs): 103.6 s |
| Disk | 21.35 GB; peak use 0.83 to 1.02 GB |

- **Two runs on one instance.** The ECS records of the two parallel tasks (each 2 vCPU) name the same container instance of the m8g.xlarge provider, and the two runs overlap from start to stop. Without overcommit, the rule above gives a pool of only 3 vCPU on that parent, so ECS placed them with CPU overcommit. Two runs on one instance took 69 s each, against 61 s alone. The probe did not record the vCPU count that each sandbox saw.
- **The traps.** The task subnet had a NACL that dropped the VPC CIDR both ways. From inside the isolated task, IMDS, the task credentials, the parent instance, a peer service of the VPC, the VPC gateway and the internet gave nothing. The task metadata endpoint gave the cluster and the task ARN, with no secret. The same peer answered from a subnet with no probe NACL (the control).
- **The image pull** is on the instance path, not the task path. The task had no route out of the VPC, and the instance still pulled the image.

## Decision

### 1. What stays trusted

The codesearch query server (the Bun server) and the git broker in it stay trusted, as in ADR-079 decision 4. They never run repository code. Only the index run runs repository code (build scripts, tsconfig plugins, Cargo build scripts), and it runs in the sandbox of decision 2. Git never runs in the sandbox: the broker makes the checkout tarball.

### 2. One isolated sandbox for each index run

- **The unit** is one index run of one repository at one commit: each SCIP indexer of each detected language and `zoekt-index`, one after the other, in one task. No other repository and no other run shares the sandbox.
- **AWS (hosted and the CDK self-host):** an ECS task with `isolationMode: ISOLATED_SANDBOX`, on an ECS Managed Instances capacity provider with `nitroEnclavesEnabled: true`, on Graviton instances (decision 6). The task has 2 vCPU and 6 GiB (the largest SCIP job of the last week: 4,951 MB RSS). The image is the codesearch image, with the runner as its command.
- **The least rights in the task:**
  - The task definition has **no task role**. Its execution role only pulls the image. The task has no `awslogs` driver.
  - The container drops all capabilities and adds none. The six capabilities of ADR-079 served only the job wrapper and the ownership walks, which decision 7 deletes.
  - The runner runs as a non-root user.
  - The runner issue confirms that the isolated mode accepts these settings. If the mode refuses one, the runner issue records the refusal and the VM stays the boundary.
- **Data in and out:**
  - The broker makes the checkout tarball from the commit (no `.git`, no hooks) and puts it in the bucket of the index runs.
  - It gives the task one presigned GET URL for a config object. Run-task overrides hold at most 8,192 characters, and one presigned URL with a session token is about 1.5 KB. The config URL ends 5 minutes after the task is created (a cold start takes about 129 s). A reader of the task description (`ecs:DescribeTasks`) or of the `RunTask` record in CloudTrail can see it, so the lock of the run bucket below makes it useless outside the VPC.
  - The config object holds the presigned GET URL of the tarball, the presigned PUT URLs of the shards and the run report, and a random run id. It holds no trace context of the broker.
  - Each URL is for one object, uses the regional S3 host, and ends with the run deadline. (The S3 gateway endpoint routes only the regional addresses: a URL on the global host timed out in the probe.) The task has no S3 rights.
  - The broker deletes the objects of a run after it reads the output. A lifecycle rule of the bucket deletes each object after one day as a second guard.
  - **The lock of the run bucket.** A presigned URL works only with the rights of its signer, so a principal outside the VPC that reads a URL cannot use it.
    - Hosted (amended 2026-12-06): the run bucket has no bucket policy. It is private, and only the broker role has S3 rights on it. The broker role has an explicit deny of each request on the run bucket that does not come through one of the two S3 endpoints (`aws:SourceVpce`). These are the S3 endpoint of the task subnet and the S3 endpoint of the broker's subnets. There is no resource control policy and no bucket policy of the guard job.
    - The CDK self-host: a bucket policy of its stack refuses each request on the run bucket that does not come through the two S3 endpoints (`aws:SourceVpce`).
  - **Who can read the config URL.** A reader of the URL who also has a run in the task subnet could fetch the config of another run there. Thus:
    - No DescribeTasks deny (CTO decision, 2026-12-07: not a risk to worry about). The limits that remain: the URL works only through the two S3 endpoints (a workload in the task subnet or the app subnets), it ends after 5 minutes, and the broker deletes the config at the start. No EventBridge rule forwards the task events of the index cluster.
    - The CloudTrail record of `RunTask` holds the overrides, so the URL too. There is no CloudTrail deny, no trail-bucket policy and no break-glass reader role (the CTO's decision, 2026-12-06). In production, only the admins can read that record today. A member of the ViewOnly group (empty on 2026-12-06) could read it too. The broker role's `aws:SourceVpce` deny limits the URL to the two S3 endpoints. An S3 gateway endpoint serves only the subnets whose route tables name it: the task subnet and the app subnets. So the URL then works for each workload in the task subnet or the app subnets: our services and the other runs, not a person outside the VPC. It works only before the runner takes the config. The admins can read the run objects directly. Decision 10 tests this for the read-only audit role. The 5-minute expiry of the config URL and the deletion of the config object limit what a reader of the record can do. The 412 alarm below catches only a reader who puts the start marker before the runner.
    - The config URL is single-use in effect. After the config GET, the first request of the runner is a conditional PUT (`If-None-Match: *`) of a start marker, and the broker then deletes the config object. If that PUT gives 412, another party was first: the runner stops the run, and the broker marks it failed and raises an alarm. A start marker that a run did not put is detected also when the run never got its config. Then the runner exits with code 4. When the start marker of that run is there, the broker marks the run failed and raises the same alarm.
- **The output is untrusted data.**
  - The broker reads the returned shard tarball with a strict reader. It accepts only regular files with the expected names, with a size limit for each file and for the whole tarball, and no link. It checks each Zoekt shard (the repository id and name in its metadata) as ADR-079 decision 4 does today.
  - The size limits fit the reader behind them (amended 2026-12-07): 1 GiB for each file, because codesearch reads a SCIP file whole, and 2 GiB for the tarball. The largest SCIP index that we know has 465 MB (the Go index of kubernetes), and the largest set of Zoekt shards of a hosted repository has 718 MB. A tarball above a limit fails the run.
  - Each SCIP reader (the merge and the graph load) checks each document and external symbol on the wire before it decodes it (amended 2026-12-07). The check makes an estimate of the heap of the decode: each message, each value and each byte counts. It drops an entry above 128 MiB of estimate, and an entry with a field that must hold one value (for example the path) more than once, so that each reader reads the same value. It keeps the entries of an index that fit in 4 GiB of estimate and in 1 GiB on the wire, in order, and drops the rest, so that a merged index stays readable. The rust-analyzer path prefix uses the same check. The kubernetes index has about 3.0 GB of estimate. A dropped entry is a gap in the graph, which the log records, not a failed run. The codesearch process serves all organizations, so a run cannot use the decode to stop it.
  - The broker reads the run report with a strict schema and a size limit: each skip reason from a closed list, and numbers for the timings. It logs no free text of the report. It decides the result of a run from its own checks of the shards.
- **No cache between runs.** The sandbox starts empty. The probe numbers include empty Go and Rust caches. A later ADR can add a cache tarball for each repository through the same S3 path.
- **The indexers stay offline** (ADR-079 decision 5 and the offline Go and Rust env). The CTO rejected dependency downloads (decision 11).

### 3. The network of a run (hosted)

- **The task subnet** is a new subnet of the hosted VPC, in the zone of the NAT instance (`Network.natAzId` in `machines/hosted`, factory repo). Its route table holds only the local route and the S3 gateway endpoint of its own (below). It has no route to the NAT instance: that route was removed on 2026-12-11, because the CTO rejected downloads (decision 11). The subnet stays in the zone of the NAT instance, because a move would replace the subnet and the capacity provider in production, and the zone gives no path out. There is no NAT gateway, no Logs endpoint and no public IPv4.
- **An S3 gateway endpoint of its own.** The existing S3 gateway endpoint serves the app subnets, and bucket policies can trust it. So the route table of the task subnet gets a second S3 gateway endpoint (free). Its policy allows only `s3:GetObject` and `s3:PutObject` on the bucket of the index runs. Thus a run reaches no app bucket, and no bucket of another account through a presigned URL that the run code brings.
- **Only S3, through the gates.** The task security group has no inbound rule. Its egress is 443 to the S3 prefix list only. Nothing else passes the security group, except DNS to the VPC resolver (below). The task subnet has no route to the NAT instance, and the NAT instance does not admit the task subnet. The CTO rejected the downloads option of decision 11, which needed that route and both gates.
- **Its NACL**, in this order:
  1. It drops all private and shared ranges in both directions: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, and each IPv6 range of the VPC (if any) with fc00::/7. These ranges hold the VPC CIDR, peered VPCs, and a Transit Gateway or VPN route. There is no exception: a run sends no telemetry.
  2. It allows the rest (S3 has public addresses).

  A NACL acts at the subnet edge, and the parent instance and the internal services are in other subnets. The runs share the task subnet, and a NACL does not act between two addresses of one subnet. So the task security group (no inbound rule, egress only to the S3 prefix list) keeps one run from another (amended 2026-12-07). The probe proved the NACL: a peer that the task security group allowed was reachable without the NACL and not with it. The private address of the NAT instance stays blocked.
- **The instance security group** has no inbound rule. The parent instance answered no port in the probe. The instances pull the codesearch image from the hosted ECR through the existing `ecr.api` and `ecr.dkr` endpoints and the S3 gateway endpoint. They reach the ECS control plane through the NAT instance, from their own subnet.
- **IMDS and the ECS endpoints:** link-local traffic does not go through a security group or a NACL, and the sandbox serves its own surrogates there. With no task role, the credentials endpoint gives 404, and IMDS gave nothing. The task metadata endpoint gives the cluster and the task ARN. This is accepted (no secret).
- **The VPC resolver stays reachable.** No security group or NACL filters the Amazon DNS server of the VPC. So repository code can look up public names, which can carry data out in the query. A DNS Firewall acts on a whole VPC, and the CTO put the task subnet in the hosted VPC, with its NAT instance (CTO decision 5). ADR-061 decision 16 keeps the AgentCore sandboxes in a VPC of their own for this reason.
  - **What the resolver answers in the hosted VPC:** the public names; the private zone `ctxpipe.internal` (the Cloud Map names of the app services and the ClickHouse node); the private zone `observability.internal` (the collector); the private DNS names of the interface endpoints (`ecr.api`, `ecr.dkr`, `logs`, `secretsmanager`, `bedrock-agentcore`); and the EC2 host names of the VPC.
  - **No connection to those names.** Each private name resolves to a private address. The NACL drops all private ranges, and the security group allows no private destination.
  - **Accepted under CTO decision 1** (2026-12-06: a run may have normal egress; only secrets, credentials and routes to internals or IMDS are forbidden). The data that a run can send out in a query is the checkout of its own repository, which it can already read.
  - A trap records the path (decision 10). This ADR builds no VPC of its own and no DNS Firewall for the runs.
- **The broker's rights.** The broker may run only the index task definition, on its cluster (an `ecs:cluster` condition). It may pass only the execution role, with `iam:PassedToService` set to `ecs-tasks.amazonaws.com`. The execution role trusts `ecs-tasks.amazonaws.com` too, so IAM alone does not stop a role override. Thus:
  - The broker never sets a `taskRoleArn` or an `executionRoleArn` override. A test of its run-task call checks this.
  - The execution role can only pull the codesearch image from its ECR repository. So a run that got it would get no other right.
- **Telemetry: the run report only** (amended 2026-12-06). A run sends no OTLP, and no port of the collector opens to repository code. The runner returns its timings and outcomes only in the strict run report, as on self-host. The broker reads the report with its strict reader and emits the spans and logs. The organization, the repository and the run id come from the broker's own state. Thus there is one telemetry path on every runtime. The task definition has no OTLP endpoint.
- **S3:** each presigned URL carries the rights of the broker for one object of the run bucket.
- **The self-host CDK** has the same NACL, security group, S3 gateway endpoint and broker rules. Its task subnet routes only to its own S3 gateway endpoint, with no default route to the NAT gateway of its VPC (`natGateways: 1`): the CTO rejected downloads on 2026-12-11 (decision 11). As on hosted, the run exports no OTLP, and the broker emits the parsed run report. The resolver path is the same: in the VPC of an operator, the resolver can also answer the private zones and the forwarded domains of that operator. The self-host docs state it, and the CDK release test runs the resolver trap.

### 4. Docker Compose self-host

- One Docker container for each index run, with the same runner and the same in and out files. Compose has no S3. The run gets a run folder of its own (the checkout tarball in, the shards out), and no other mount.
- **No network:** `--network none`. The data moves through the run folder, and the indexers stay offline, so a run needs no network. The broker logs the parsed run report.
- **The least rights:** `--cap-drop ALL` with no added capability, a non-root user, `no-new-privileges`, the Docker default seccomp profile, and a read-only root filesystem except the run folder and a tmpfs for `/tmp`. The container has limits for memory, CPU and process count. It gets no Docker socket, no host network and no `--privileged`.
- **A narrow runner** starts the container: create, start, wait and remove of the index image, with fixed options.
  - Only codesearch can call it: it listens on a UNIX socket in a volume that only codesearch mounts.
  - It makes the run folder itself, under a fixed root, from a run id with a strict format. It refuses a run id whose folder exists.
  - It refuses each other mount and each other option. codesearch does not get the Docker socket itself.
- **The output files are untrusted.** Repository code can put a symlink or a FIFO in place of the shard tarball or the report. So codesearch opens each output file of the run folder with `O_NOFOLLOW` and `O_NONBLOCK`, and it checks with `fstat` that the file is a regular file with one link. Then the strict readers of decision 2 apply.
- The probe ran the same index run as one container on a developer Mac: 369 ms from `docker run` to the first instruction, 41.9 s in all.

### 5. The CDK: only the index runs leave Fargate

The query server stays on Fargate. Only the index runs move off Fargate, to a Managed Instances capacity provider, because isolated tasks run only there. The query server no longer runs indexer jobs, so it gets a smaller size: 0.25 vCPU and 2 GB for small, 0.5 vCPU and 4 GB for medium. On Managed Instances, it would keep one instance up all month ($146.77).

### 6. Capacity: one instance always on, autoscaling above it

**The always-on instance is one m8g.xlarge** (4 vCPU, 16 GiB, $146.77 a month on demand). It takes the runs first. The lead of the epic accepted this choice on 2026-12-06. The CTO asked for a small instance, so the reasons follow.

- **The rule gives the smallest size.** The parent keeps the vCPUs of its first core (the AWS rule in the context above), and Graviton has one thread per core. So a 4 vCPU parent has a pool of 3 vCPU. A `.large` parent (2 vCPU) has a pool of 1 vCPU and cannot hold a 2 vCPU sandbox. The `.medium` sizes are not supported. So the smallest Graviton parent is an `.xlarge`.
- **The smallest `.xlarge` is c8g.xlarge** (4 vCPU, 8 GiB, $130.42 a month). It holds one run at a time. Nobody has checked that it holds the 6 GiB sandbox: the sandbox takes about 6.7 GiB of the pool, so the parent must need less than 1.3 GiB.
- **The smallest is not the cheapest.** With one run at a time, the second of two runs at once starts a new instance. In the replay of the measured week at the probed speed, a c8g.xlarge floor costs $206.19 a month at the expected use. An m8g.xlarge floor costs $161.72. With c8g.xlarge, 130 of the 1,113 runs of the week wait for a new instance (up to 2 minutes). With m8g.xlarge, 22 runs wait.
- **Two runs on one m8g.xlarge** need CPU overcommit (the pool has 3 vCPU). The probe showed that ECS places them so (the context above). The infra issue checks it again before the floor is built: two runs on one instance, and the vCPU count in each sandbox. If ECS places only one, the m8g.xlarge floor costs $229.19 at the expected use. Then the floor becomes c8g.xlarge, after a check that it holds the 6 GiB sandbox.
- **Older types cost a little less, with slower runs.** An m6g.xlarge floor costs $152.39 at the expected use, but each run takes 1.7 times as long (102 s against 60 s in the probe). An m7g.xlarge floor costs $159.91, and the probe did not measure its speed. The m8g.xlarge floor is the cheapest of the four at peak use ($172.68).
- **Above the floor,** the capacity provider starts more m8g.xlarge instances when a run finds no free slot. A new instance takes about 129 s to the first instruction (28 s warm). The provider ends an idle one after `infrastructureOptimization.scaleInAfter` (the cost uses 15 minutes, [ASSUMED 1]).
- **The self-host CDK** scales to zero.
- **The size is a setting.** The type and the count of the always-on instances and the type of the autoscaled instances are settings of the deploy. They can change without a new ADR, for example to c8g.xlarge after the check above.

### 7. What this ADR deletes from ADR-079

The build removes each item and its tests when no runtime uses the in-container path:

- The git lock: no git network command during a job (ADR-079 decision 7, `networkOrJob`, `withSandboxJob`). A clone never waits for an index run again.
- The argv rule: no tenant data in the argv of a child (ADR-079 decision 7, `childArgv`). A run sees no process of the broker.
- The wrapper path of the index jobs: their Landlock grants, their seccomp filter with the socket ban (ADR-079 decisions 2, 3 and 5), their ABI minimum and their start self-test (ADR-079 decision 8). C# can come back in the sandbox (its MSBuild host needs a UNIX socket).
- The `/dev/shm` scratch grant, its memory count, its inode limit, and the memfd deny of the index jobs ([CTX-1928](https://linear.app/ctxpipe/issue/CTX-1928)). Each run has its own `/dev/shm` and its own memory limit.
- The ownership walks (`chown-tree`, `recover`) and the write classes of the indexers (ADR-079 decision 2).
- The scope gids and the folder modes that close `stat` and `readlink` (ADR-079 decision 6). The keyed scope names and their key stay for ast-grep (decision 8).
- The job uid pool and the reaper with its uid trick (ADR-079 decision 2). The end of the task ends each process of the run.
- The symlink scan (ADR-079 decision 10).
- The recovery at start (`reap-all` and the walk of the pool uids back to root). With no index job in the query server container, no pool uid exists.
- The root user and the six capabilities of the query server container, and `elasticfilesystem:ClientRootAccess` on the EFS access point (ADR-079 decision 2 and its build plan item 7). The query server then runs as a non-root user with no added capability. Its data gets that user as its owner once, at the change.
- The deploy setting that selects the old or the new index path (decision 9), with the old branch.

### 8. What stays

- **The git hardening of the broker** (ADR-079 decision 4, `brokerGitEnv`): explicit `GIT_DIR`, hooks off, `core.fsmonitor` off, only HTTP and HTTPS, the env allow-list, and the commondir rewrite of each worktree.
- **The token and organization checks** of each route ([ADR-080](ADR-080-codesearch-tokens-signed-with-an-ed25519-key.md)), and the repository and Workspace checks of each request.
- **The contained reads** of the query server (`paths.ts`): each read of a checkout or a shard resolves inside its repository, with `O_NOFOLLOW` and `fstat`.
- **The time limits:** the wall-clock limit of each SCIP indexer ([CTX-1920](https://linear.app/ctxpipe/issue/CTX-1920)) inside the run, and a deadline for the whole task. After the deadline, the broker stops the task, and the run is a skip with the reason `timeout`.
- **The no-download rule** and the clean skips of each indexer (ADR-079 decision 5).
- **The volume lock** (ADR-079 decision 2). It keeps a waiting task from emptying the hot Zoekt folder of the running task.
- **A reduced wrapper for ast-grep.** Structural search runs at request time, and a warm sandbox start (28 s) is too slow for a request. ast-grep runs no repository code, but it parses hostile files with native parsers. So it keeps `checkout-sandbox` in a reduced form, with the fail-closed rules of ADR-079 decision 8 (a minimum Landlock ABI, the start self-test, no off switch):
  - the uid of the query server (decision 7 makes it non-root with no capability, so no uid change is possible), with `no_new_privs`, an empty env, and a session and a process group of its own (`setsid`);
  - Landlock: read on its one checkout and the system folders only, with no `/proc`, no `/dev/shm` and no other data folder, so that it cannot list a folder of another repository or read the argv of git;
  - a seccomp **allow-list**: only the calls that ast-grep needs (from a trace of its test corpus), and each other call refused. The hosted kernel is 6.1, below Landlock ABI 6, so Landlock has no signal scope there. Thus the rules against the query server, which has the same uid, come from seccomp alone:
    - `kill`, `tkill`, `tgkill`, `rt_sigqueueinfo` and `rt_tgsigqueueinfo` only with its own pid or tgid as a constant argument, never 0 or a negative value (`kill(0)` signals the whole process group);
    - `prlimit64`, `sched_setaffinity`, `sched_setparam`, `sched_setscheduler` and `sched_setattr` only with its own pid or 0 (0 is the caller itself for these calls);
    - `setpriority` only with `PRIO_PROCESS`, and `ioprio_set` only with `IOPRIO_WHO_PROCESS`, each with its own pid or 0. The user and group forms act on each process of the uid, which holds the query server;
    - `fcntl` only with commands that set no owner and no signal (no `F_SETOWN`, `F_SETOWN_EX` or `F_SETSIG`), and `ioctl` only with the commands of the allow-list (no `FIOSETOWN` or `SIOCSPGRP`);
    - refused: `pidfd_open`, `pidfd_send_signal`, `pidfd_getfd`, `process_madvise`, `process_vm_readv`, `process_vm_writev`, `move_pages`, `migrate_pages`, `kcmp`, `ptrace`, each socket, `fork`, `vfork`, `clone` without `CLONE_THREAD`, `clone3` (threads only), `io_uring_setup` and the other `io_uring` calls, `userfaultfd`, `perf_event_open` and `bpf`;
  - a memory limit and a time limit. At the time limit, the broker ends its one process.

  Without `/proc`, it cannot read the argv or the env of the query server or of git. This needs no uid pool, no ownership walk, no scope gid, no capability and no git lock. The keyed scope names of ADR-079 decision 6 stay, and Landlock refuses to list the data folders. So `stat` of a folder of another repository needs the scope key, which only the query server reads.

### 9. The migration order

1. **Hosted** first: the capacity provider and its always-on instance, the task definition, the task subnet with its route table and its gates, its NACL, its security groups, the reduced wrapper of ast-grep, and the broker path behind a setting of the deploy. Then the index runs of all organizations move.
2. **The CDK self-host:** the Managed Instances capacity provider for the index runs, the same task definition, and the smaller Fargate query server.
3. **Docker Compose:** the run container and its narrow runner.

Each step ships the traps of decision 10 for its runtime before any organization moves. Two independent security audits of the hosted path run before production. The deletions of decision 7 follow when all three runtimes use the new path, because the self-host images run the same code.

### 10. The acceptance tests

For each runtime, in the release test of that runtime: the traps of the probe (IMDS, the credentials endpoint, AWS credentials, the parent ports, a peer service of the VPC, the gateway), each with its control. Also:

- Hosted: from the sandbox, these give a timeout: the internet, the private address of the NAT instance, an RFC 1918 address outside the VPC CIDR, each port of the collector, and a service of the app subnets.
- Hosted and CDK: through its S3 endpoint, a run reaches no app bucket, and a presigned PUT URL to a bucket of another account is refused. A presigned URL of a run, used from outside the VPC, is refused. The config URL of one run, replayed from another run after the start marker, gives 404. A start marker that is already there (412) stops the run and raises the alarm. A run-task call of the broker role with a `taskRoleArn` override (also with the execution role ARN) is refused or never made.
- Hosted and CDK: a lookup of a name under a test-controlled domain reaches the resolver. The trap records the path that this ADR accepts, so that the audits and the self-hosters see it.
- Each runtime: the broker's spans and logs of a run come from its parsed report, and a run report with an unknown field is refused.
- Hosted: the read-only audit role of production gets `AccessDenied` for `cloudtrail:LookupEvents`, for a log object of the organization trail, for a CloudTrail log group (if one exists), and for `s3:GetObject` on the run bucket. This tests the premise of the CTO's decision of 2026-12-06.
- Compose: the run container has no network interface except loopback, no capability, and a non-root user. The narrow runner refuses a mount outside its run root and a run id whose folder exists. codesearch refuses an output file that is a symlink or a FIFO, and the read does not block.
- ast-grep: a crafted reader cannot list the data folder, open a file of another checkout, read `/proc` (the argv and the env of the query server), make a socket, start a process (`fork`, `clone` without `CLONE_THREAD`, `clone3`), or use `io_uring`, `userfaultfd`, `perf_event_open` or `bpf`. On the hosted 6.1 kernel, it cannot signal, limit or move the query server through any call of the seccomp list above: the signal calls (also `kill(0)` and a negative pid), `setpriority(PRIO_USER, 0)`, `ioprio_set(IOPRIO_WHO_USER, 0)`, `pidfd_open`, `pidfd_send_signal`, `fcntl(F_SETOWN)` with `F_SETSIG` on a pipe, `ioctl(FIOSETOWN)`, `prlimit64`, `setpriority`, the `sched_set*` calls, `ioprio_set`, `process_madvise`, `move_pages`, `migrate_pages` and `kcmp`.
- Each runtime: the repository-code traps of ADR-079 decision 9 (a build script, a tsconfig plugin, a Cargo build script) run in the sandbox and reach nothing of another repository.
- Each runtime: a run cannot read the broker env, the argv of git, or a file of another run.
- Each runtime: the broker refuses a returned tarball with a link, an unexpected name or too many bytes, and a run report outside its schema.
- Each runtime: the index of a run is the same as today on the fixture repositories.

### 11. Rejected: dependency downloads

Rejected by the CTO on 2026-12-11: downloads add run time that is not worth it here. The indexers stay offline.

This list stays as a record of the rejected option. Nothing builds it.

- **What it is:** the package managers of a run download dependencies through the NAT instance. A stricter form sends them only through the allow-list proxy of Agent Vault. Then a run reaches only the registries (Maven Central, the Gradle plugin portal, Packagist, the Go module proxy, crates.io, npm).
- **What it fixes:**
  - Java and Kotlin, which give no index today (`build_failed`).
  - PHP (`no_vendor`).
  - Go and Rust get fuller references: offline, they lose 0 to 20% of them (ADR-079, the accepted cost of no download).
- **What it needs on hosted:**
  - the task security group allows 443 to the registries (or to Agent Vault), and the NAT instance admits the task subnet;
  - a public address of its own for the task subnet on the NAT instance (a second Elastic IP and an nftables SNAT rule), so that tenant code never leaves from the address of the backend, the worker or Agent Vault. No allow-list may trust that address;
  - a rate and connection limit for the task subnet on the NAT instance (nftables `limit` and `ct count`), with an alarm, so that a run cannot use up the bandwidth, the burst credits or the connection table of the shared t4g.nano;
  - traps: the public address of a run differs from the backend's, and a flooding run does not slow the egress of Agent Vault.
- **What it needs on Compose:** a dedicated bridge network for the runs. Traffic from a container to the host goes through the `INPUT` chain, not `DOCKER-USER`. So it needs an `INPUT` drop for the run bridge (only established return traffic), and a `DOCKER-USER` drop of 169.254.0.0/16 and the private ranges. Its traps: a service that listens on the host is not reachable from a run, and neither are IMDS and a LAN address.
- **What it costs:**
  - Run time: each run downloads its dependencies again, because no cache stays between runs. A Maven or Gradle project often needs some hundreds of MB. Nobody measured it.
  - Volume: hosted pays no fee for data in. But the NAT instance is a t4g.nano with a low base bandwidth and burst credits, and the limit above applies. A larger NAT instance or a cache for each repository can follow.
  - Risk: the install code of a third-party package then runs next to the checkout of the tenant, with a path out. The Agent Vault allow-list limits where it can send data.

### 12. Later: the agent sandboxes

[ADR-082](ADR-082-agent-sandboxes-in-nitro-isolated-sandboxes.md) replaces this decision: the agent sandboxes share the capacity provider and the cluster of the index runs.

The same platform can run the agent sandboxes: one isolated task for each agent session, on its own capacity provider and cluster, with its own subnet, NACL and security group. These points are open for that ADR:

- A warm start of 28 s is too slow for each tool call, so a session keeps its task.
- The egress policy of a session.
- Its workspace storage: EFS works in an isolated sandbox, and the sandbox does the NFS mount and the TLS.
- Its credentials: a task role with only the rights of the session.

## Cost

The basis (the method and the raw numbers are in the private evidence document):

- us-west-2, on demand. m8g.xlarge: $0.17952 an hour EC2 and $0.02154 an hour Managed Instances fee (AWS Price List API, 2026-12-06).
- A replay of the 1,113 index runs of 2026-11-29 to 2026-12-05 (production traces), against the capacity of decision 6. A run that finds no free slot starts an m8g.xlarge, which is ready 129 s later. A run takes the slot that frees first.
- The network adds no NAT hours and no endpoint hours: the NAT instance and the ECR endpoints exist, and a run sends nothing through the NAT instance. Each new instance pulls the 1.485 GB image through the ECR endpoint ($0.01 a GB).
- The query server, today's hosted cost and the self-host lines come from an earlier cost model (the evidence document, section 3).

**Nitro, hosted** (USD a month; the m8g.xlarge floor with two runs on each instance; each run holds its slot for today's wall time plus 28 s, [ASSUMED 3]):

| Scenario | Runs a month | Floor | Overflow instance hours | Overflow | EBS, S3, image pull | Nitro total | With the query server |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Low: the 2 quiet days, each day | 1,658 | 146.77 | 0 | 0.00 | 2.68 | 149.45 | 168.50 |
| Expected: the measured week | 4,836 | 146.77 | 111.0 | 22.32 | 5.30 | 174.40 | 193.45 |
| Peak: the peak day, each day | 7,665 | 146.77 | 238.2 | 47.89 | 7.08 | 201.74 | 220.79 |

- At the expected use, 35 of the 1,113 runs of the week (3.1%) wait for a new instance at today's wall time (at most 129 s), and 22 (2.0%) at the probed speed (the floor table below). At the low use, none waits.
- At the probed speed (each run 0.59 times its time of today), the expected total is $161.72. With a 5-minute idle tail, it is $160.82.

**The floor types** (USD a month, at the probed speed of each type; m7g at today's time, because the probe did not measure it):

| Floor | Runs at once on each instance | Always on | Low | Expected | Peak | Runs that wait (Expected) |
| --- | --- | --- | --- | --- | --- | --- |
| c8g.xlarge (the smallest) | 1 | 130.42 | 140.41 | 206.19 | 257.16 | 11.7% |
| **m8g.xlarge (selected)** | 2 | 146.77 | 149.45 | 161.72 | 172.68 | 2.0% |
| m8g.xlarge, if ECS places only one | 1 | 146.77 | 157.77 | 229.19 | 277.88 | 13.3% |
| m7g.xlarge | 2 | 133.43 | 136.11 | 159.91 | 185.02 | 2.9% |
| m6g.xlarge (runs 1.7 times as long) | 2 | 125.91 | 128.59 | 152.39 | 177.50 | 2.9% |

**The totals** (USD a month):

| Shape | Low | Expected | Peak |
| --- | --- | --- | --- |
| Today, hosted: the codesearch share of the shared r7g.large, 150 GB gp3, S3 | | 61.16 | |
| The query server alone after the move: an r7g.medium share, 50 GB gp3, S3 | | 19.05 | |
| Hosted after the move: Nitro and the query server | 168.50 | 193.45 | 220.79 |
| Self-host CDK small: Fargate and EFS today → a smaller Fargate query server and Managed Instances | | 33.75 → 44.33 | |
| Self-host CDK medium: the same | | 70.51 → 103.88 | |

- **The always-on instance is most of the cost.** The pure run time (warm start and index, one run on each instance, no idle tail) is $24.03 a month.
- **The query server line at $19.05** needs the shared host to shrink from r7g.large to r7g.medium. ClickHouse and codesearch then share 1 vCPU. On the same r7g.large, the line is $51.52.
- **Self-host** scales to zero. The index runs use one m8g.xlarge 4 hours a day (small) or 10 hours a day (medium). Its VPC already has one NAT gateway, so the network adds no NAT hours.

**The three assumptions that remain:**

1. **[ASSUMED 1] A 15-minute idle tail** of each instance above the floor. The probe did not measure how fast Managed Instances ends an idle instance (`scaleInAfter`).
2. **[ASSUMED 2] 30 GB of gp3 for each instance** while it runs. The probe did not measure the volumes of a Managed Instances instance.
3. **[ASSUMED 3] A run holds its slot for its wall time of today** plus 28 s. The time of today includes waits for a pipeline or the SCIP slot. At the probed speed, the expected total is $12.68 a month less.

The S3 requests change a total by less than $1 a month.

## Consequences

- No index run shares a kernel, a process list, a network or a disk with another run, of the same or of another organization. The rules that guarded the shared container go.
- Clones never wait for an index job. The 429 stall of 2026-12-05 cannot happen again in this form.
- C# can index again (the socket ban goes).
- Each run starts in 28 s on a warm instance, instead of at once. With m8g, a whole run is still faster than production today (about 60 s against 104 s p50). 2 to 3% of the runs wait up to about 2 minutes more for a new instance.
- Go and Rust start with an empty cache in each run.
- Hosted codesearch costs about $193 a month at the expected use, against $61 today. The always-on instance is most of the difference.
- A run reaches only the run bucket and the VPC resolver. It sends nothing through the shared NAT instance: the CTO rejected the downloads option (decision 11).
- Runner telemetry is the parsed run report on every runtime: the broker emits it.
- ast-grep keeps a small wrapper of its own in the query server.
- Each runtime has its own runner path: an ECS task on AWS, a container on Compose. The runner and the in and out format are the same.
- **Residue:** ECS makes an EC2 instant fleet for each instance that it starts. The records stay `active` after the instances end, and the account cannot delete them (an explicit deny on `ec2:TerminateInstances` for managed instances). They hold no capacity and cost nothing.

## Open points for the build

- **How the floor stays up.** The build confirms how a Managed Instances capacity provider keeps one instance up all the time (a minimum on the provider, or a placeholder task). It also confirms that ECS places a run on a free slot of a running instance before it starts a new one.
- **The run deadline** for the whole task, and the setting of `scaleInAfter`.

## Rejected options

- **A loopback git proxy, so that the git lock can go.** The CTO called it over-engineering: it removes one shared part, not the shared container.
- **Per-job namespaces with bubblewrap or nsjail on EC2.** The CTO considered them too fragile. A new `/proc` in a container also needs unmasked `/proc` paths, and an ECS task definition cannot set a seccomp profile or `systempaths`.
- **An AgentCore microVM for each hosted run, and a container for each self-host run on an index host.** Replaced by one platform for hosted and the CDK, with the isolation of a VM and capacity as instances.
- **The confidential mode (`CONFIDENTIAL_SANDBOX`).** It protects the run from the parent instance, which is ours and trusted. It needs an attestation policy and gives nothing here.
- **A NAT gateway, a CloudWatch Logs endpoint, or a fully private network with six new interface endpoints.** The CTO selected the NAT instance: it exists, and it costs no new hours.
- **An OTLP intake for the runs** (a port of the collector with a rate limit, and a pipeline that marks the free text as untrusted). Rejected 2026-12-06 ([CTX-1949](https://linear.app/ctxpipe/issue/CTX-1949)): the broker emits the telemetry of a run from the parsed report, so repository code reaches no port of the collector.
- **A deny of `ecs:DescribeTasks` on the index cluster for each role except the broker role.** Rejected by the CTO on 2026-12-07: not a risk to worry about.
- **CloudTrail denies, a trail-bucket policy and a break-glass reader role.** Rejected by the CTO on 2026-12-06: in production only the admins can read the `RunTask` record, and they can read the run objects directly.
- **A bucket policy or a resource control policy on hosted's run bucket.** Rejected by the epic lead's ruling of 2026-12-06. The private bucket, the broker-only rights and the broker role's `aws:SourceVpce` deny are sufficient. Each extra policy is one more place that can open the bucket.
- **Scale to zero for hosted.** The CTO selected one instance that is always on, so that most runs start warm.
- **A bridge network for Compose runs.** A Compose run needs no network, and a bridge needs host firewall rules in two chains. The CTO also rejected the downloads option of decision 11 that needed it.
- **ast-grep in an isolated task.** A warm start of 28 s is too slow for a request, and the task would need a copy of the checkout for each request.
