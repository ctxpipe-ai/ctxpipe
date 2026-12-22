# ADR-082: Agent sandboxes in Nitro isolated sandboxes

**Status:** Accepted 2026-12-12 (amended 2026-12-22: self-host on AWS runs on Nitro too, decision 14) | **Date:** 2026-12-11 | **Tags:** sandbox, nitro, ecs, agentcore, agent-vault, security, hosted, cost

Ticket: [CTX-2076](https://linear.app/ctxpipe/issue/CTX-2076).

This ADR changes other ADRs as follows, from the start of its build:

- [ADR-061](ADR-061-hosted-ctxpipe-on-aws-behind-cloudflare.md):
  - Decisions 14, 15 and 17 (the AgentCore runtime, its invoke path and its memory snapshot) go.
  - Decision 16: the egress through Agent Vault stays. The CTO reversed the separate sandbox VPC on 2026-12-11: "We don't need a separate VPC, that was never a requirement." The instance-metadata exception of CTX-1219 goes too.
  - Decision 21: the preview AgentCore runtime in `previews/base` goes. The previews run their agent sessions on Nitro (decision 10a).
  - The Workspace warm pool of the decision 18 amendment goes. A pool of blank tasks (decision 2) replaces it.
  - "Alternatives not taken" listed Nitro Sandboxes on ECS Managed Instances. This ADR selects them.
- [ADR-048](ADR-048-native-postgres-sandbox-ownership.md) and [ADR-049](ADR-049-self-host-chat-sandbox-stock-docker.md) (amendment 2026-12-22): the EC2 Docker host of AWS CDK goes (decision 14). Docker Compose keeps ADR-049.
- [ADR-081](ADR-081-one-nitro-sandbox-for-each-index-run.md) decision 6: the agent sessions share the capacity provider of the index runs. ADR-081 decision 12 ("Later: the agent sandboxes") is this ADR.
- The floor of ADR-081 decision 6 is not this ADR's change. CTO decision 5 (2026-12-11) sets it: one m8g.large always on, in a provider with m8g.large and m8g.xlarge. No index run fits on an m8g.large, so the index runs always use m8g.xlarge instances. The floor work of ADR-081 replays the index runs on that floor (their cost and their wait). This ADR did not measure them.

## Context

### The agent sandboxes today

The hosted agent sandboxes run on AgentCore Runtime (ADR-061 decisions 14 to 18). There are three kinds:

- **Ingest shards.** Each shard of an ingest run gets one session, for at most 60 minutes.
- **Chat conversations.** Each conversation gets one session. After 5 idle minutes, the sweep pushes the work to git and stops the session.
- **The Workspace warm pool.** A pool session holds a clone of one Workspace and waits up to 12 minutes for a new conversation.

The backend and the worker reach a session only through the AWS API: `InvokeAgentRuntimeCommand` for a command, and `InvokeAgentRuntime` to a shim in the session, which also carries each HTTP request to OpenCode. The session reaches the internet and the backend only through Agent Vault (ADR-049), with a vault of its own for each run. The vault refuses each host that no rule names. AgentCore serves the credentials of its execution role in each session (CTX-1219). Nothing in the session can close that path.

### Production use (2026-11-15 to 2026-12-10, AgentCore metrics)

| Measure | Value |
| --- | --- |
| Session-hours | 728 in 26 days |
| Sessions at once, time-weighted average | 1.17 |
| Sessions at once, 5-minute maximum | 0 in 37% of the time; at most 3 in 93%; at most 9 in 99%; peak 33 |
| Average use of one session | 0.10 vCPU and 2.15 GB |
| AgentCore cost (usage × the V2 Graviton price: $0.1276 a vCPU-hour, $0.0169 a GB-hour) | about $41 a month |
| Time to create a session (14 days) | p50 2.6 s, p90 3.5 s |

Ingest shards are most of the use: 665 shards in 15 days, p50 9.3 minutes, p90 55 minutes. Chat use is small. The Workspace pool had 0 hits in the same 15 days.

ADR-061 said that AgentCore costs less below about 2 sessions at once on average. The measured average is 1.17.

### What Nitro gives

ADR-081 ("What Nitro gives") describes the platform: an ECS task with `ISOLATED_SANDBOX` runs in a lightweight VM with its own kernel, on ECS Managed Instances. With no task role, the task gets no credentials, and the metadata surrogate gives nothing. This is stricter than AgentCore.

The start-time probe of the index runs (2026-12-11) measured the start of an isolated task:

- **Warm** (the instance is up): about 10 s for the placement and the network interface, plus about 2 s for the container start, plus about 8 s for each GB of compressed image. The data volume of each instance has 125 MB/s, and each task copies its image through it. The codesearch image (1.5 GB) gives 25.5 s; an image of 58 MB gives 11 s.
- **Cold** (a new instance): about 25 s for the instance, plus the first pull of the image. The codesearch image gives 127 s; the 58 MB image gives 35 s. Each new task definition revision pays the first pull again on each instance.
- **A pool of started tasks** that poll a presigned URL starts its work 0.3 to 1.3 s after the claim.

### The CTO's decisions (2026-12-11)

- The agent sandboxes move from AgentCore to Nitro isolated sandboxes. One reason is cost: the agent sessions and the index runs can then share the instances that are always on.
- No separate VPC. The agent sandboxes run in the hosted VPC, in a task subnet of their own, beside the task subnet of the index runs. The VPC resolver is accepted as a path out, as in ADR-081 decision 3 (CTO decision 1 of 2026-12-06).
- The agent tasks share the capacity provider and the cluster of the index runs, not a provider of their own.
- Decision 5: the floor of the capacity provider is the smallest type that can hold work.
- No change to the AgentCore path before the CTO accepts this ADR.

### The probe (2026-12-11, the self-host sandbox account, us-west-2)

The probe copied the hosted shape: one VPC, an instance subnet behind a NAT, an index task subnet and an agent task subnet, each with a NACL that drops all private ranges, and Agent Vault (the production image digest) behind a PrivateLink endpoint service. The endpoint's network interface was inside the agent task subnet. Each task had `ISOLATED_SANDBOX`, no task role, no capability, a non-root user and no log driver.

| Measure | Result |
| --- | --- |
| m8g.medium | ECS refuses the capacity provider: "Managed Instances capacity provider with Nitro Enclaves enabled must specify at least one instance type that supports Nitro Enclaves." |
| m8g.large | registers 6,088 MiB and 2,048 CPU units. A 4 GiB task takes 4,511 MiB (one fits), and a 2 GiB task takes 2,416 MiB (two fit). An index run (2 vCPU, 6 GiB) does not fit: ECS refuses the placement before any launch. The sandbox sees 1 vCPU. |
| m8g.xlarge | registers 13,347 MiB and 4,096 CPU units. An index run takes 6,611 MiB. So it holds 4 tasks of 1 vCPU and 2 GiB (by CPU), or 1 index run and 2 such tasks, or 2 index runs. |
| Inside a session | 1 vCPU, 4.2 GiB, 20 GB of disk |
| A full clone of a large public repository through Agent Vault, then a grep, a git log and a read of each file | 1 vCPU / 4 GiB: the clone 145 s (3.1 GB on disk), the git log 7 s. 0.5 vCPU / 2 GiB: the clone 297 s, the git log 24 s. Memory in use peaked at about 0.5 GiB in both (5-second samples). |
| The channel through Agent Vault (decision 3) | echo p50 5 ms, p90 8 ms; a command 14 ms; an OpenCode request p50 4 to 6 ms; a 1 MiB file write 44 ms, a read 26 ms. A poll held for 120 s passes Agent Vault and the load balancer. After 60 idle minutes (195 polls, no error, at most 0.19 s between two polls), an echo took p50 4 ms. |
| A WebSocket upgrade through Agent Vault | no answer: Agent Vault takes the request and does not answer it |
| From a session: IMDS, the parent instance, a peer task in the same subnet, a task in the index subnet, Agent Vault's API, the backend direct, the NAT and the internet | timeout |
| The credentials endpoint | HTTP 404 |
| The Agent Vault proxy with no credential, or with a wrong credential | HTTP 407 |
| Through the proxy: a host that no rule names; a backend port that no rule names | HTTP 403; HTTP 403 |
| The VPC resolver | answers public names and the EC2 names of the VPC (the accepted path) |
| EFS in an isolated task | The sandbox mounts EFS (NFS 4.1 through a local TLS tunnel) through the task's own network interface. With the mount open in the task security group, the code in the container reaches the NFS port of the mount target too. |

## Decision

### 1. One isolated task for each session

- **Ingest:** one task for each shard. The task lives as long as the shard (at most 60 minutes).
- **Chat:** one task for each conversation. The task stays across turns. The lifecycle of today stays: the sweep pushes the work and stops the task after 5 idle minutes. The sweep also stops a task after 8 hours (the AgentCore `maxLifetime` today), and the task has a deadline of its own as a second guard.
- **The size** is a setting: **1 vCPU and 2 GiB.** A session uses 0.10 vCPU and 2.15 GB on average on AgentCore (AgentCore counts the page cache too). In the probe, a large clone and the reads after it used about 0.5 GiB, so 2 GiB is enough. 0.5 vCPU took twice as long for the clone and 3.5 times as long for the git log, and it saves only about $4 a month (the cost section). Both sizes put 2 tasks on an m8g.large.
- **The task ends with its session.** It never serves a second session.

### 2. A pool of blank, started tasks

A session starts on a task that is already up, so that it does not wait for the start of a task (a ruling of the security lead of the sandbox work, 2026-12-11):

- A pool task holds no tenant data and no vault credential until its claim. It polls its config URL once a second.
- **The row of a pool task** has three states. The broker writes the row as `starting` when it calls `RunTask`. The row goes to `ready` at the admission, and to `claimed` at the claim.
- **The pool loop** of the broker runs each second. For each `starting` row, it reads `DescribeTasks` and does the admission check. It also starts a new pool task while the number of `starting` and `ready` rows is less than the pool size plus the number of waiting sessions, inside the limit of decision 8. The count and the insert of the `starting` row happen under one Postgres advisory lock, so two brokers never start more tasks than the rule allows. So each claim starts a refill, and a burst of sessions starts its tasks at the same time, not one after the other. The cost replay models this: each claim starts its own refill when it arrives.
- **One start path.** When the pool is empty, a session waits for the next pool task, and it claims that task at its admission. There is no other start path.
- **The admission.** The broker sets a row to `ready` when `DescribeTasks` shows the task `RUNNING` and its container has no `exitCode`. The claim statement takes only a `ready` row. Just before it writes the config, the broker does the same check again. While an answer leaves out a young task, the broker asks again until the handoff deadline: only a task that ECS shows as running gets the config. If the check fails, the broker deletes the row and takes another pool task.
- **A stop removes the row.** Each stop event of a pool task deletes its row. If the row was `claimed`, the broker fails that session and closes its vault.
- One session claims a pool task once, through the presigned config URL of the task, as in ADR-081. The broker writes the config object. The task reads it, and it puts a single-use start marker. The broker then deletes the config.
- **The claim is atomic.** A pool task is a row in Postgres. A broker is a backend or worker task. It claims a pool task in one statement that only one broker can win: `update … where id = (select … for update skip locked)`. The Workspace pool claims a session in this way today.
  - The statement marks the row as claimed, with the session and the time.
  - The broker then writes the config object with `If-None-Match: *`, so a second write to the same object fails.
  - A broker that loses the row or the write never uses that task. It takes another pool task, or it waits for the next one.
- A claimed pool task ends with its session. It never goes back to the pool.
- **No task stays without an owner.** The lifecycle sweep runs each minute.
  - It stops each agent task that has no pool row and no session.
  - It skips a `starting` row until 5 minutes after the `RunTask` call. After that time, it stops the task and deletes the row.
  - It runs `DescribeTasks` for each `claimed` row. If the task is not `RUNNING`, it fails the session and closes its vault. An answer without the task (`MISSING`, or a refusal of IAM) counts as a stop only when the row is older than 5 minutes: ECS can leave out a task that started just before, and it shows a stopped task for about an hour. The pool loop and the handoff use the same rule. So a stop event that is lost or late keeps a vault open for 1 minute at most when ECS shows the stopped task. When each answer leaves the task out, the vault closes at the first sweep that is more than 5 minutes after the start of the task.
  - It stops each claimed task whose first channel poll did not come within 60 s of the claim. It fails that session and closes its vault. So a broker that stops between the claim and the config write leaves no task behind.
  - It fails a session that no sandbox row names 5 minutes after its claim, when its channel does not answer. So a broker that stops while it creates the sandbox leaves no session behind. A long clone keeps its session, because its broker answers.
  - It deletes a channel row that has no pool row after 10 minutes.
- **A pool task has a deadline of its own.** It reads the expiry from its config URL (`X-Amz-Date` and `X-Amz-Expires`), and it exits at that time if no claim came.
- **One release, one pool.** The deploy gives each broker the ARN of the task definition with its revision. The broker starts that revision, and it writes the ARN in the pool row and in the wait. It counts and claims only pool tasks of its own ARN, so during a deploy no session gets the agent image of the other release. The limit of decision 8 counts the tasks of all revisions. It counts a wait and the task that started for it as one place, and it keeps the place of a session that waits. The sweep stops a `ready` task of another revision 10 minutes after its start, and the task keeps its place until ECS accepts its stop. A broker of the version before this rule records no ARN and starts the latest revision: a broker takes such a task into its pool when ECS shows that the task has its own revision.
- **The pool size** is a deploy setting. The default is 1 (the ruling). The floor (one m8g.large) holds 2 tasks of this size, so a pool of 2 fits the floor too; its cost is in the cost section.
- A pool task whose config URL nears its end is stopped and replaced, 10 minutes before the expiry (decision 6).
- The index runs keep the `RunTask` env path of ADR-081.
- The Workspace warm pool of today goes: it holds a clone of one Workspace, and it had no hit in 15 days.

### 3. The command channel: the session connects back through Agent Vault

ECS has no API that runs a command in an isolated task, except ECS Exec, which needs a task role (rejected below). So the session agent in the task opens the channel:

- The session agent replaces the AgentCore shim. After its claim, it polls a channel route of the backend through the channel vault of the session (decision 11), with an HTTP long-poll. It runs the commands that it gets, and it sends each result with a POST. It forwards each OpenCode request to OpenCode on loopback.
- **HTTP long-poll, not a WebSocket.** In the probe, Agent Vault took a WebSocket upgrade request and gave no answer. A long-poll held for 120 s passed Agent Vault and the load balancer.
- The channel route is a callback rule of the channel vault, the same kind of rule as the tool bridge today: a bearer rule on the exact channel path. Agent Vault adds a bearer token of that session to each request, and the sandbox never sees the token. Agent Vault keeps its port rule: only a callback rule can name a port other than 443.
- **The backend binds a poll to its session only by that bearer token,** never by a session id or another value that the sandbox sends. A request with no valid token gets nothing.
- Only the session opens connections. Nothing opens a connection into the task: the task security group has no inbound rule.
- **The rendezvous.** The poll arrives at one backend task, but a turn or a shard can run on another backend or worker task. Postgres names the task that holds the channel of a session, and a command goes there with one internal hop. The hop is live, not a queue in Postgres, because an OpenCode request streams its answer back. The worker gets the callback rules of the backend.
- **The internal hop is authenticated** with the backend's internal credentials, and it is not on a path that a callback rule of a vault or the public API reaches.
- Each command and each result is untrusted data, as today. The backend reads them with the limits of today.

### 4. The network (hosted)

- **The agent task subnet** is a new subnet of the hosted VPC, beside the task subnet of the index runs, in the zone of the NAT instance. It has a route table of its own, which holds only the `local` route and the S3 prefix list to an S3 gateway endpoint of its own. It has no `0.0.0.0/0` route: the sessions reach Agent Vault through its PrivateLink endpoint in the subnet, and nothing else needs a path out. The index task subnet has the same rule (ADR-081 decision 3).
- **An S3 gateway endpoint of its own**, as the index task subnet has in ADR-081. The broker of the agent tasks is the backend and the worker, not codesearch. So the agent config needs a bucket that the role of that broker owns. Each task subnet then has its own route table and its own endpoint, as in ADR-081.
  - The agent config bucket is private. Only the role of the agent broker has S3 rights on it.
  - **The policy of the agent endpoint**, in the form of the index endpoint of ADR-081: it allows only `s3:GetObject` and `s3:PutObject` on the objects of the agent config bucket. The principal must be the role of the agent broker (the backend or the worker). `aws:PrincipalAccount` and `aws:ResourceAccount` must be the hosted account. So tenant code in a session cannot write to a bucket of its own in another account through the regional gateway endpoint.
  - The role of the agent broker has an `aws:SourceVpce` deny on the agent config bucket, as the index broker has on the run bucket. It names only the agent endpoint and the S3 endpoint of the broker's subnets. The deny of the run bucket does not name the agent endpoint.
- **Agent Vault through PrivateLink**, as today: the interface endpoint of the Agent Vault endpoint service has its network interface inside the agent task subnet. So the NACL needs no exception, and nothing in the subnet reaches the management API (14321).
- **The task security group** has no inbound rule. Its egress is the Agent Vault endpoint on 14322 and 443 to the S3 prefix list. Nothing else.
- **The NACL** of the subnet drops all private and shared ranges in both directions (the list of ADR-081 decision 3), then allows the rest. A NACL does not act between two addresses of one subnet, so the security group keeps one session from another (as ADR-081, amended 2026-12-07).
- **IMDS and the ECS endpoints:** with no task role, the credentials endpoint gives 404, and IMDS gives nothing. The task metadata endpoint gives the cluster and the task ARN. This is accepted, as in ADR-081.
- **The VPC resolver** stays reachable. A session can look up public names and the private names of the hosted VPC. This is accepted under CTO decision 1 of 2026-12-06, as in ADR-081 decision 3. The NACL and the security group refuse each connection to a private address.
- **The instances** run in the app subnet of the NAT zone, as the index instances do. They reach ECS through the NAT instance, and ECR through the existing endpoints. No new interface endpoint is necessary.

### 5. Credentials and the config handoff

- **No task role.** Nothing in a session needs AWS: git and the model go through Agent Vault, and the config comes through a presigned URL. The execution role only pulls the sandbox image. The task has no log driver.
- **The config object** holds four things: the proxy URL with the session credential, the CA of the proxy, the address of the channel route, and the proxy URL with the channel credential. It holds no repository or organization name. The `RunTask` overrides, the task description and CloudTrail show only the presigned URLs (the GET of the config and the PUT of the start marker), never a proxy credential.
- **The secrets in a session** stay as today: the proxy token of the turn vault (it ends with the vault, ADR-049) and the OpenCode password of each turn. The session agent also holds the channel credential (decision 11), in its memory only. These are not AWS credentials.
- **The broker rights:** the backend and the worker may run only the agent task family, on the shared cluster and capacity provider (a preview: its own, decision 10a), in the agent task subnet, with no public address. They always pass the security group of the agent sessions, and no other group. They never set a `taskRoleArn` or `executionRoleArn` override (the conditions of ADR-081 decision 3). A test of the run-task call of the broker checks the security group and the overrides (decision 13).

### 6. Security of the pool

- **(a) The URL lifetime and the replacement.**
  - A presigned URL ends when the temporary credentials that signed it end. The task-role credentials of a broker last about 6 hours (the start-time probe: 6.0 h left at the start of a task).
  - An SDK can sign with credentials that it refreshes only 5 to 15 minutes before their end. So the broker forces a fresh fetch of its credentials before it signs the config URL of a pool task.
  - The broker signs the URLs of a pool task with an expiry (`X-Amz-Expires`) of **5 hours**. The fresh credentials have about 6 hours left, so the URL ends at its expiry, not earlier.
  - The broker stops and replaces each pool task 4 h 50 min after the signing. This margin of 10 minutes keeps a claim away from a URL that is about to end. If the broker fails to stop the task, the task exits at the expiry by itself (decision 2).
  - This is about 60 times the 5 minutes of an index run (ADR-081). But the config object exists only from the claim until the task reads it, about 1 s (b). A pool task waits with no tenant data and no credential (c).
  - The replacement costs little: on the floor, a new pool task is ready about 16 s after its start (the start-time probe), once in 5 hours for each pool task.
- **(b) The holders of the URL and the claim race.**
  - A reader of the task record can read the config URL. CTO decision, 2026-12-07: not a risk to worry about. The limits that remain: the config exists only from the claim until the task reads it (about 1 s), the start marker with its 412 alarm, the delete at the claim, the aws:SourceVpce deny, and the vault of a session closes when the session ends.
  - Before the claim, the config object does not exist. Each poll of a pool task, and each request of another holder of the URL, gets 404 with no data.
  - At the claim, the broker writes the config object. The pool task reads it within about 1 s and puts the start marker with `If-None-Match: *`.
  - If another workload that has the URL puts the start marker first, the pool task gets 412 and exits with code 3. The broker logs the alarm event `start_marker_taken` (as ADR-081), fails the session and closes its vault, so the proxy credential in the config stops working. The session starts again on a new pool task.
  - The broker watches the stop of each pool task. A stop deletes the row. If the row was `claimed`, the broker fails the session and closes its vault. The sweep also checks each `claimed` row (decision 2).
- **(c) What a pool task reaches before its claim.** The same as an index run, with one stated exception.
  - The same: no task role, the same NACL rules (all private ranges dropped), and no inbound rule.
  - The exception: a pool task uses the security group of the agent sessions, which allows egress to the Agent Vault endpoint on 14322 and 443 to the S3 prefix list. An awsvpc task cannot change its security group, and the session needs the endpoint after its claim.
  - The limit of the exception: before its claim, a pool task runs only our image, with no tenant code and no credential. Agent Vault answers 407 to a request with no credential and to one with a wrong credential (the probe).
  - The index runs keep a separate security group, which has no 14322 rule: its only egress is 443 to the S3 prefix list.
- **(d) The cost of the polling.** One GET a second is 3,600 GETs an hour for each pool task. At $0.0004 for each 1,000 GETs (404s count), this is $0.0014 an hour, about $1.05 a month for each pool task.

### 7. Storage: the task disk, and git as the durable state

- The checkout is on the 20 GiB ephemeral disk of the task. AgentCore gives 9.8 GB, so the 6 GB repository cap stays and can grow later.
- Git stays the durable state: a push before each stop, as today. Uncommitted files are lost at a stop, as today.
- **No EFS.** No security group of the agent or index tasks allows port 2049. The NACL drops each private address, so it drops the EFS mount targets too.
  - The evidence (the probe): the sandbox mounts EFS through the task's own network interface, and with the mount open, the code in the container reaches the NFS port of the mount target too. Without EFS IAM authorization, that code could then read each access point of the file system. IAM authorization needs a task role, so AWS credentials in the sandbox.
  - ADR-061 rejected a shared EFS for the same reason. A clone takes p50 5.5 s, so EFS would save little.

### 8. Capacity: the index provider, shared

- The agent tasks run on the Managed Instances capacity provider of ADR-081 decision 6, with CTO decision 5: one provider with `allowedInstanceTypes` m8g.large and m8g.xlarge. One m8g.large is always on (the floor), and m8g.xlarge instances start when needed. The floor holds 2 agent tasks and no index run. The pool tasks hold slots of the floor. The index runs (2 vCPU, 6 GiB) and the agent sessions above the floor use m8g.xlarge (4 agent tasks, or 1 index run and 2 agent tasks). The placement on this provider is proven in the build of the floor. The types and the count stay settings of the deploy.
- The isolation is the same as between two index runs: a VM for each task. Each kind of task keeps its own subnet, NACL and security group.
- **A limit for the whole deploy.** At most 10 agent tasks run at a time. Each row of the pool counts, also a `failing` one, because its task can still run. Ingest gets at most 8 of them, so chat always has room. The account has 16 on-demand vCPUs, so the limit leaves one m8g.xlarge for the index runs. The limits are constants in the code, and they apply only to nitro.
  - A session takes its place before its claim, as a row of `agent_sandbox_waits`. The count of the places and the insert hold the advisory lock of decision 2. The rows of the pool hold no organization, so this count sees the sessions of each organization.
  - A session with no place fails at once, as at the limit of its organization. A chat gets the same error code (`sandbox_capacity`), with a text that does not name the organization. An ingest shard waits and holds no worker slot ([ADR-052](ADR-052-ingestion-sandbox-skills-patches.md), "The wait for a sandbox").
- One provider has no priority. An ingest burst can start new m8g.xlarge instances, which the index runs use too. The wait of the index runs on this floor comes from the floor work of ADR-081 (above). This ADR did not measure it.

### 9. The image of the agent tasks

- The agent image (the `agentcore` target of the chat sandbox image today) is 236 MB compressed for arm64. The start-time probe measured a refill of a pool task on the floor (an m8g.large) in about 16 s with a small image. With a 1.5 GB image, it measured 25.5 s on an m8g.xlarge. On the m8g.large, the rate below gives about 36 s for that image (an estimate). On an m8g.large, the image phase is twice as long as on an m8g.xlarge (half the EBS throughput).
- **The target is 120 MB compressed or less.** It moves the refill toward the 16 s of a small image, and it shortens the first pull after each deploy.
- **The gain is small.** With the pool, the image size changes only the refill and the first pull, not the claim. The cost table assumes the refill of a small image: 16 s, measured with a 58 MB image on an m8g.large. The image phase there is about 16 s for each GB, so the 236 MB image of today adds about 3 s to each refill. The replay was not run again for the 236 MB image. An earlier replay used another basis: a 4 GiB task, and refills of 14 s and 13 s for the two image sizes. It also started the refill of a waiting claim only when that claim got its task. In that replay, the claims that wait went from 18% to 17%. Their mean wait went from 62 s to 52 s. These figures are indicative only.
- How: a final stage that copies only what runs (Node, the arm64 binaries of OpenCode and ast-grep, git, ripgrep, curl and the session agent); no npm, no apt lists, no documents; and a check of each tool that no code path uses (for example `gh`).
- The image cut is a separate PR, after the CTO accepts this ADR, with a low priority.

### 10. What goes with the AgentCore delete step

When all sessions run on Nitro, these go:

- The AgentCore runtime, its endpoint and its execution role, and the preview AgentCore runtime (decision 10a).
- The separate sandbox VPC, with its DNS Firewall and its endpoints.
- The instance-metadata exception of the ingest egress check (`169.254.169.254`). The check then refuses every metadata endpoint.
- The shim and its blob staging. AgentCore logs the text of each command; a task with no log driver logs nothing.
- The Workspace warm pool.
- The AgentCore branches of the sandbox provider.

### 10a. The previews

- The previews move to Nitro too, so that they test the path of production. ADR-061 decision 21 gives them one preview AgentCore runtime in `previews/base`. That runtime goes with the delete step.
- `previews/base` gets the shared network parts: an agent task subnet with its route table, its S3 gateway endpoint, its NACL and its security group, and the Agent Vault endpoint in it.
- **Each preview has its own scope**, because each preview runs unmerged code on its backend and worker. Each `pr` stack gets its own ECS cluster, its own Managed Instances capacity provider (m8g.large and m8g.xlarge) and its own agent config bucket.
  - The role of a preview has S3 rights only on its own bucket, and ECS rights only on its own cluster (an `ecs:cluster` condition). So it cannot read the config of another preview, or stop its tasks.
  - The role of a preview has the same `aws:SourceVpce` deny on its own bucket as on hosted (decision 4). It names only the agent endpoint of the previews and the S3 endpoint of the preview subnets. So a preview config URL works only in the preview VPC.
  - The sweep and the pool of a preview see only its own cluster and its own rows (each preview has its own database, ADR-061 decision 20).
  - The policy of the agent endpoint of the previews has the same form as on hosted. It allows only `s3:GetObject` and `s3:PutObject` on the agent config buckets of the previews (one name prefix). The principal must be a preview broker role. `aws:PrincipalAccount` and `aws:ResourceAccount` must be the preview account. A bucket name is global, so the account conditions stop a bucket with the same prefix in another account.
  - The route table of the preview agent subnet holds only the `local` route and its S3 endpoint, as on hosted. The security group keeps the sessions of two previews apart in the shared subnet, as on hosted.
- The previews have no floor and a pool of 0 (both are deploy settings). So they have no fixed cost. A session in a preview waits for a task start, about 46 s on a new instance (an estimate for the agent image, as in the cost section; decision 2, one start path).
- The previews move first (decision 12), and the traps of decision 13 run on a preview before they run on hosted. The trap run sets the pool size of that preview to 1, because several traps need a pool task before its claim.

### 11. What stays

- Agent Vault and the run vault model: one vault for each run, `unmatchedHosts: deny`, the port rule, and the callback rules.
- **Amendment (2026-12-22, lead ruling for CTX-2089 and CTX-2090):** a nitro session has two vaults for the session, not
  one for each run. Both live as long as the task, and both close when the task stops and when the session ends.
  - The session vault gives the commands their credential. At each turn (and each ingest step), the broker replaces the
    rules of this vault with exactly the rules of that turn. It never holds the `sandbox-channel` rule.
  - The channel vault holds only the `sandbox-channel` rule. Only the session agent, which runs as root, has its
    credential, so each command of the channel reaches the session agent. This needs one rule: no command that runs as
    root runs code of a repository, because root can read the memory of the session agent.

  The turn removes its rules before it releases the conversation. A
  resumed session stops the processes of an earlier turn before it gets the rules of the next turn.
- The sandbox provider interface (`SandboxProvider`), with a new `nitro` value of `SANDBOX_PROVIDER`.
- The lifecycle sweep, the idle stop, the organization limits, and git as the durable state.
- Docker Compose: the Docker provider of ADR-049 does not change.
- **Amendment (2026-12-22, CTO decision): self-host on AWS runs on Nitro too.** Before, this decision kept the Docker
  provider of ADR-049 for each self-host path. The CTO: "ship Nitro to the hosted version and to the CDK". Decision 14
  gives the details.
- **Who runs ctxpipe is a setting of its own.** Nitro runs on hosted and in the stack of a customer (`@ctxpipe/aws-cdk`), so `SANDBOX_PROVIDER` says only where the sandboxes run. With `CTXPIPE_SELF_HOST=true`, nitro gets two product rules of Docker: chat needs no GitHub repository or connection, and a plain git URL can use a private host, `http://` and another port. Without that exact value, the rules of hosted apply. This changes the plain git rule of [ADR-052](ADR-052-ingestion-sandbox-skills-patches.md) (revision 2026-10-18), which named Docker only. On both, each vault is `deny`: a chat on self-host reaches only the hosts of its rules, as on hosted. A Workspace with no connection gets rules that fetch its own repository, with no credential, only while the sandbox is set up: they go before the agent gets its prompt. Each vault rule that holds a credential keeps the check of hosted: the backend's own callback name, or port 443 of a public host. Agent Vault refuses private and metadata addresses that its network allowlist does not hold, so the allowlist must hold the address of a private git host. On self-host, the security group of Agent Vault reaches only the callback ports of the backend, the allowlist of the operator, and ports 80 and 443.

### 12. The migration order

1. The infra (factory): the agent task subnet, its route table, its S3 gateway endpoint and the agent config bucket, its NACL and security group, the Agent Vault endpoint in it, the agent task definition, the pool, and the broker rights.
2. The session agent in the sandbox image, and the `nitro` provider with the channel route. The previews move first (decision 10a), and the traps of decision 13 run on a preview.
3. The traps of decision 13, then two independent security audits, before any organization moves.
4. Ingest first (background work), then chat.
5. The AgentCore delete step (decision 10).

### 13. The acceptance tests

In the release test of the hosted runtime, each with its control:

- From a session and from a pool task before its claim: IMDS, the credentials endpoint, the parent instance, a peer task in the same subnet, a task in the index task subnet, Agent Vault's management API, the backend direct, the NAT instance and the internet give nothing. The proxy gives 407 with no credential.
- Through the proxy: a host that no rule names gets 403. A callback port that no rule names gets 403.
- The deployed route tables: the table of the agent task subnet holds only the `local` route and its own S3 gateway endpoint, on hosted and in the previews.
- The deployed endpoint policies: the policy of the agent endpoint allows nothing except `s3:GetObject` and `s3:PutObject` on the agent config bucket, for the role of the agent broker, with `aws:PrincipalAccount` and `aws:ResourceAccount` set to the account. The same check runs on the preview endpoint.
- The deployed security groups: the index-run group has no egress except 443 to the S3 prefix list. The agent group has no egress except 14322 to the Agent Vault endpoint and 443 to the S3 prefix list. No group of the agent or index tasks allows 2049.
- The config URL of a pool task gives 404 before the claim. After the claim it gives 404 again. A start marker that is already there gives 412, exit code 3 and the alarm. A `RunTask` with a role override is refused or never made.
- The preview bucket: a valid preview config URL fails from outside the preview VPC.
- The preview endpoint: from a preview session, a bucket in another account whose name has the prefix of the preview config buckets refuses a PUT and a GET through the endpoint.
- The S3 paths: from an agent session, a valid index-run URL (a GET and a PUT) fails. From an index run, a valid pool URL fails. The agent endpoint refuses each bucket except the agent config bucket.
- The sweep: a task with no pool row and no session is stopped. A `starting` row is not stopped before 5 minutes, and is stopped after them. A stopped pool task has no row. A claim never takes a task that is not `RUNNING`, or that has a container exit code. With the stop event of a claimed task held back, the next sweep fails the session on the stopped task and closes its vault. A claimed task with no channel poll within 60 s is stopped, and its vault is closed. A pool task with no claim exits at the expiry of its URL.
- The run-task call of the broker always passes the security group of the agent sessions and no other group, in the agent task subnet, with no public address and no role override.
- A pool task whose URL nears its end is replaced.
- Two brokers that claim one pool task at the same time: one wins, the other never uses the task. A second config write to the same object fails.
- The channel route refuses a poll with no bearer token, or with the token of another session.
- The internal hop of the rendezvous refuses a request from a session (through the proxy) and from the public API, with and without a session token.
- A lookup of a test-controlled name reaches the resolver (the accepted path is recorded).
- The channel: a command, a result, an OpenCode request, a poll held for 120 s, and 60 idle minutes, with the round-trip times recorded.

### 14. Self-host on AWS (amendment, 2026-12-22)

`@ctxpipe/aws-cdk` runs its chat and ingest sandboxes on Nitro from 4.0.0. The Docker sandbox host of
[ADR-049](ADR-049-self-host-chat-sandbox-stock-docker.md) goes from the package. No version on npm had it, so there is no
migration path and no option to choose.

- **The shape is the hosted one:** the task of decision 1, the pool of decision 2, the channel of decision 3, the credentials
  of decision 5, and a task subnet with no default route and an S3 gateway endpoint of its own (decision 4).
- **The stack has its own cluster and capacity provider** for the agent tasks, with `m8g.large` for each `size`. Its index
  runs stay in the codesearch task, so the agent tasks share the provider with nothing.
- **Agent Vault is one Fargate task of the stack,** with a private DNS name. It has no load balancer, no PrivateLink and no
  stored data. The agent tasks reach only its proxy port. When ECS replaces the task, the open turns and ingest steps fail.
- **The stack makes the two subnets** (agent tasks, Agent Vault) in `network.agentSubnetCidr`, because the operator must not
  build the closed subnet by hand.
- **`agentPoolSize`** (0 to 10, default 1) is the pool of decision 2. With 0, no instance runs at rest.
- **The egress is that of hosted.** An agent reaches only the hosts that a rule names: GitHub, the model proxy and its
  tools. A Workspace with no GitHub connection has a rule for its repository only during the setup of the sandbox. It cannot install packages or call other sites. Docker Compose keeps the open rule of ADR-049.
- **`CTXPIPE_SELF_HOST=true`,** which the package sets, permits plain git URLs that are private or `http://`, and chat with no
  GitHub connection. A private git server also needs its address in `agentVaultNetworkAllowlist`. Such a chat clones from the
  exact stored URL, which has no `.git` at its end: a git server that redirects to the path with `.git` fails the clone.
- **Docker stays only for Docker Compose.**

## Cost

**At today's use, this shape costs about $133 a month, against $41 for AgentCore (3.2 times). With a pool of 1, 16% of the claims wait, about 19 s on average.**

The m8g.large floor is in the plan of ADR-081 either way (the CTO keeps one small instance that is always on, and no index run fits on it). So against that plan, the move adds about $59 a month, about $18 more than AgentCore today.

The basis:

- The replay of the 26 days above, in 5-minute steps: the sessions at once and the session starts of each step.
- The measured placement, for a task of 1 vCPU and 2 GiB: the m8g.large floor holds 2, and each m8g.xlarge holds 4. The table also gives the 4 GiB size (1 on the floor, 2 on an m8g.xlarge) and 0.5 vCPU (2 and 5).
- us-west-2, on demand, with the Managed Instances fee: m8g.xlarge $0.20106 an hour, m8g.large $0.10054 an hour. An instance above the floor stays 15 minutes after its last need (ADR-081, [ASSUMED 1]).
- With no pool, each start waits for a task start: about 16 s on a free slot and about 46 s on a new instance. With a pool, a claim waits only when the pool is empty. Each claim starts its own refill when it arrives (decision 2), so the refills of a burst run at the same time. A claim that finds the pool empty takes the first task that becomes ready. A refill takes about 16 s on a free slot (the start-time probe). On a new instance, it takes about 46 s: an estimate between the 35 s cold start of the probe with a 58 MB image and its 127 s with a 1.5 GB image. The claims fall at random times in their step (10 runs).
- "Peak" is the busiest day (2026-11-24) for each day of a month.
- No new interface endpoint and no new NAT: the hosted VPC has them. The new S3 gateway endpoint and the agent config bucket cost nothing at this use.

**The shape of this ADR and its options** (USD a month). The first cost column is what the agent tasks add above the floor. No index run fits on the m8g.large floor, so the floor serves only the agent tasks, and the second column adds its cost ($73.39 a month):

| Task size | Pool | Above the floor (expected) | With the floor (expected) | Claims that wait (expected) | With the floor (peak) | Claims that wait (peak) |
| --- | --- | --- | --- | --- | --- | --- |
| AgentCore today | | | 41 | 0% (create p50 2.6 s) | 122 | 0% |
| **1 vCPU, 2 GiB (this ADR)** | **1 (the default)** | 59 | **133** | **16%**, mean wait 19 s | 283 | 16%, mean wait 15 s |
| 1 vCPU, 2 GiB | 2 (fills the floor) | 111 | 184 | 4%, mean wait 16 s | 311 | 3%, mean wait 11 s |
| 0.5 vCPU, 2 GiB | 1 | 55 | 129 | 15%, mean wait 18 s | 258 | 15% |
| 0.5 vCPU, 2 GiB | 2 (fills the floor) | 106 | 180 | 4%, mean wait 16 s | 285 | 3% |
| 0.5 vCPU, 2 GiB | none | 26 | 100 | each start waits 16 to 46 s | 200 | each start |
| 1 vCPU, 4 GiB | 1 | 138 | 212 | 17%, mean wait 20 s | 458 | 17% |
| 1 vCPU, 4 GiB | 2 | 224 | 297 | 5%, mean wait 17 s | 544 | 3% |

The polling adds about $1 a month for each pool task, and the table holds it. The image size changes no cost in this table (decision 9 gives its small gain in wait).

**The other shapes, with a task of 1 vCPU and 4 GiB and no pool.** A is the shared capacity provider; B is a provider of its own for the agent tasks (an earlier size, for comparison; "wait" here: the share of starts that also wait for a new instance):

| Shape | Floor | Expected | Starts that wait | Peak | Starts that wait |
| --- | --- | --- | --- | --- | --- |
| A-large, with each new instance an m8g.large (one provider with both types; ECS selects the type, and the replay cannot model that choice, so this is the other bound) | 0 | 60 | 26% | 282 | 22% |
| A, an m8g.xlarge floor (superseded by decision 5), with no index run on the floor | 0 | 42 | 16% | 239 | 15% |
| A, an m8g.xlarge floor (superseded by decision 5), with one index run always on the floor | 0 | 77 | 20% | 324 | 17% |
| B-xlarge: a floor of its own, one m8g.xlarge | 147 | 189 | 16% | 386 | 15% |
| B-large: a floor of its own, one m8g.large | 73 | 133 | 26% | 355 | 22% |
| B-large ×2: two m8g.large | 147 | 182 | 18% | 358 | 21% |
| B-medium | not possible: ECS refuses a Nitro capacity provider with only m8g.medium | | | | |

- **At today's use, the shape of this ADR costs about 3.2 times AgentCore:** about $133 a month with the floor, against about $41. The agent tasks add about $59 above the floor. With a pool of 2, which fills the floor, the cost is about $184 (4.5 times), and about 4% of the claims wait.
- **A provider of its own was not replayed** at the size of 1 vCPU and 2 GiB with a pool. The only rows of that shape are for a 4 GiB task with no pool (the table above). The CTO selected the shared provider (2026-12-11).
- **The start.** AgentCore creates a session in p50 2.6 s. With a pool of 1, most claims start in about 1 s, and about 1 claim in 6 finds the pool empty and waits, about 19 s on average at the expected use (ingest bursts). With a pool of 2, about 1 claim in 25 waits.
- **With growth:** the AgentCore cost grows with each session-hour. On the shared capacity, each m8g.xlarge holds 4 agent tasks for $0.20 an hour, and a session can use a free slot of an instance that the index runs started. The replay does not count those free slots, so its Nitro numbers are upper bounds.

## Consequences

- No agent session has AWS credentials. The credential path of AgentCore (CTX-1219) goes.
- No session shares a kernel, a process list, a network or a disk with another session or with an index run.
- The agent sessions and the index runs use one platform, one capacity provider and one kind of trap test.
- The separate sandbox VPC, its DNS Firewall and its endpoints go with the AgentCore delete step. The resolver path is accepted for the sessions, as for the index runs.
- With a pool of 1, most sessions start in about 1 s. About 1 claim in 6 waits for a refill, about 19 s on average, which is slower than AgentCore (p50 2.6 s).
- At today's use, the hosted cost of the agent sandboxes goes from about $41 to about $133 a month (3.2 times) with a pool of 1, the m8g.large floor included.
- The config URL of a pool task lives 5 hours, against the 5 minutes of an index run. A reader of the task record can read it (decision 6 (b), CTO decision of 2026-12-07).
- The backend gets a channel route and a rendezvous of its own. The worker gets the callback rules of the backend.
- The Workspace warm pool goes. A pool of blank tasks replaces it.

## Open points for the build

- **The pool size** stays a deploy setting with the default 1. The build can tune it from its own replay.
- **The rendezvous** of the channel: the table that names the holder of a channel, and the hop between backend and worker tasks.
- **The image cut** (decision 9), in its own PR.

## Rejected options

- **The Docker sandbox host as an option of the CDK package** (2026-12-22). Two sandbox platforms on AWS need two sets of
  network rules, tests and documents. A Docker container shares the kernel of its host, and a Nitro task does not.
- **ECS Exec as the command channel.** It needs a task role with the `ssmmessages` rights, so AWS credentials come back into the sandbox, which Nitro otherwise removes.
- **A WebSocket channel.** An upgrade does not pass Agent Vault.
- **Inbound connections from the backend to the task.** The connect-back needs no inbound rule.
- **A separate sandbox VPC with a DNS Firewall.** The CTO reversed it on 2026-12-11. The resolver path is accepted, as for the index runs.
- **A capacity provider of its own** (an m8g.xlarge or m8g.large floor for the agent tasks only). Its cost at the chosen size and pool was not replayed. For a 4 GiB task with no pool, the table above gives its rows. The CTO selected the shared provider (2026-12-11). A `.medium` floor is not possible.
- **EFS for the Workspace storage** (decision 7).
- **A config sealed to a key of the pool task.** A reader of the task record can read the config URL. CTO decision, 2026-12-07: not a risk to worry about (decision 6 (b)). The seal needed a key pair in each pool task, a key PUT with a time limit, a timed admission, two more alarms, and an HPKE library in the image.
- **A task role for each session.** It needs an IAM role for each organization or session, and only EFS would use it.
- **The Workspace warm pool on Nitro** (decision 2).
- **Staying on AgentCore.** The CTO decided the move on 2026-12-11. At today's use, AgentCore costs less (the cost section).
