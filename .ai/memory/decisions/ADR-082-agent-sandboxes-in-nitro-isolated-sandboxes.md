# ADR-082: Agent sandboxes in Nitro isolated sandboxes

**Status:** Proposed (2026-12-11) | **Date:** 2026-12-11 | **Tags:** sandbox, nitro, ecs, agentcore, agent-vault, security, hosted, cost

Ticket: [CTX-2076](https://linear.app/ctxpipe/issue/CTX-2076).

This ADR changes other ADRs as follows, from the start of its build:

- [ADR-061](ADR-061-hosted-ctxpipe-on-aws-behind-cloudflare.md):
  - Decisions 14, 15 and 17 (the AgentCore runtime, its invoke path and its memory snapshot) go.
  - Decision 16: the egress through Agent Vault stays. The CTO reversed the separate sandbox VPC on 2026-12-11: "We don't need a separate VPC, that was never a requirement." The instance-metadata exception of CTX-1219 goes too.
  - The Workspace warm pool of the decision 18 amendment goes. A pool of blank tasks (decision 2) replaces it.
  - "Alternatives not taken" listed Nitro Sandboxes on ECS Managed Instances. This ADR selects them.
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
- **A pool task has a key of its own.** At its start, the task makes a key pair in memory. Its first request puts the public key once, with `If-None-Match: *`, to a presigned PUT URL. The private key never leaves the memory of the task.
- **Each presigned PUT URL signs the `if-none-match` header** (it is in `X-Amz-SignedHeaders`). So S3 refuses a PUT that leaves out the header, and a second PUT to the same object gets 412. This applies to the key, to the config write and to the start marker.
- **The row of a pool task** has three states. The broker writes the row as `starting` when it calls `RunTask`. The row goes to `ready` at the admission, and to `claimed` at the claim.
- **The pool loop** of the broker runs each second. For each `starting` row, it reads the key object and `DescribeTasks`, and it does the admission check of decision 6 (b). It also starts a new pool task while the number of `starting` and `ready` rows is less than the pool size plus the number of waiting sessions. So each claim starts a refill, and a burst of sessions starts its tasks at the same time, not one after the other. The cost replay models this: each claim starts its own refill.
- **One start path.** When the pool is empty, a session waits for the next pool task, and it claims that task at its admission. There is no other start path.
- **The admission.** The broker reads the public key once, when it sets the row to `ready`, and it stores the key in the row. At the claim, it seals the config only to that stored key.
- **A stop removes the row.** Each stop event of a pool task deletes its row. If the row was `claimed`, the broker fails that session and closes its vault.
- One session claims a pool task once, through the presigned config URL of the task, as in ADR-081. The broker seals the config object to the public key of that task. The task reads and opens the config, and it puts a single-use start marker. The broker then deletes the config. A reader of the config URL gets only the sealed object (decision 6 (b)).
- **The claim is atomic.** A pool task is a row in Postgres. A broker is a backend or worker task. It claims a pool task in one statement that only one broker can win: `update … where id = (select … for update skip locked)`. The Workspace pool claims a session in this way today.
  - The statement marks the row as claimed, with the session and the time.
  - The broker then writes the config object with `If-None-Match: *`, so a second write to the same object fails.
  - A broker that loses the row or the write never uses that task. It takes another pool task, or it waits for the next one.
- A claimed pool task ends with its session. It never goes back to the pool.
- **No task stays without an owner.** The lifecycle sweep runs each minute.
  - It stops each agent task that has no pool row and no session.
  - It skips a `starting` row until 5 minutes after the `RunTask` call. After that time, it stops the task and deletes the row.
  - It runs `DescribeTasks` for each `claimed` row. If the task is not `RUNNING`, it fails the session and closes its vault. So a stop event that is lost or late keeps a vault open for 1 minute at most.
  - It stops each claimed task whose first channel poll did not come within 60 s of the claim. It fails that session and closes its vault. So a broker that stops between the claim and the config write leaves no task behind.
- **A pool task has a deadline of its own.** It reads the expiry from its config URL (`X-Amz-Date` and `X-Amz-Expires`), and it exits at that time if no claim came.
- **The pool size** is a deploy setting. The default is 1 (the ruling). The floor (one m8g.large) holds 2 tasks of this size, so a pool of 2 fits the floor too; its cost is in the cost section.
- A pool task whose config URL nears its end is stopped and replaced, 10 minutes before the expiry (decision 6).
- The index runs keep the `RunTask` env path of ADR-081.
- The Workspace warm pool of today goes: it holds a clone of one Workspace, and it had no hit in 15 days.

### 3. The command channel: the session connects back through Agent Vault

ECS has no API that runs a command in an isolated task, except ECS Exec, which needs a task role (rejected below). So the session agent in the task opens the channel:

- The session agent replaces the AgentCore shim. After its claim, it polls a channel route of the backend through its own vault session, with an HTTP long-poll. It runs the commands that it gets, and it sends each result with a POST. It forwards each OpenCode request to OpenCode on loopback.
- **HTTP long-poll, not a WebSocket.** In the probe, Agent Vault took a WebSocket upgrade request and gave no answer. A long-poll held for 120 s passed Agent Vault and the load balancer.
- The channel route is a callback rule of the run vault, the same kind of rule as the tool bridge today: a bearer rule on the exact channel path. Agent Vault adds a bearer token of that session to each request, and the sandbox never sees the token. Agent Vault keeps its port rule: only a callback rule can name a port other than 443.
- **The backend binds a poll to its session only by that bearer token,** never by a session id or another value that the sandbox sends. A request with no valid token gets nothing.
- Only the session opens connections. Nothing opens a connection into the task: the task security group has no inbound rule.
- **The rendezvous.** The poll arrives at one backend task, but a turn or a shard can run on another backend or worker task. Postgres names the task that holds the channel of a session, and a command goes there with one internal hop. The hop is live, not a queue in Postgres, because an OpenCode request streams its answer back. The worker gets the callback rules of the backend.
- **The internal hop is authenticated** with the backend's internal credentials, and it is not on a path that a callback rule of a vault or the public API reaches.
- Each command and each result is untrusted data, as today. The backend reads them with the limits of today.

### 4. The network (hosted)

- **The agent task subnet** is a new subnet of the hosted VPC, beside the task subnet of the index runs, in the zone of the NAT instance. It has a route table of its own: the S3 prefix list to an S3 gateway endpoint of its own, and `0.0.0.0/0` to the NAT instance, which does not admit the subnet.
- **An S3 gateway endpoint of its own**, as the index task subnet has in ADR-081. A session runs code that its tenant controls, and it has an outside path through Agent Vault. So it must not reach the run bucket of the index runs.
  - The agent config is in a bucket of its own, the agent config bucket. It is private, and only the broker role has S3 rights on it.
  - The policy of the agent endpoint allows only `s3:GetObject` and `s3:PutObject` on the agent config bucket.
  - The broker role's `aws:SourceVpce` deny of the run bucket does not name the agent endpoint. The deny of the agent config bucket names only the agent endpoint and the S3 endpoint of the broker's subnets. So an index-run URL fails from an agent session, and a pool URL fails from an index run.
- **Agent Vault through PrivateLink**, as today: the interface endpoint of the Agent Vault endpoint service has its network interface inside the agent task subnet. So the NACL needs no exception, and nothing in the subnet reaches the management API (14321).
- **The task security group** has no inbound rule. Its egress is the Agent Vault endpoint on 14322 and 443 to the S3 prefix list. Nothing else.
- **The NACL** of the subnet drops all private and shared ranges in both directions (the list of ADR-081 decision 3), then allows the rest. A NACL does not act between two addresses of one subnet, so the security group keeps one session from another (as ADR-081, amended 2026-12-07).
- **IMDS and the ECS endpoints:** with no task role, the credentials endpoint gives 404, and IMDS gives nothing. The task metadata endpoint gives the cluster and the task ARN. This is accepted, as in ADR-081.
- **The VPC resolver** stays reachable. A session can look up public names and the private names of the hosted VPC. This is accepted under CTO decision 1 of 2026-12-06, as in ADR-081 decision 3. The NACL and the security group refuse each connection to a private address.
- **The instances** run in the app subnet of the NAT zone, as the index instances do. They reach ECS through the NAT instance, and ECR through the existing endpoints. No new interface endpoint is necessary.

### 5. Credentials and the config handoff

- **No task role.** Nothing in a session needs AWS: git and the model go through Agent Vault, and the config comes through a presigned URL. The execution role only pulls the sandbox image. The task has no log driver.
- **The config object** holds three things: the proxy URL with the session credential, the CA of the proxy, and the address of the channel route. It holds no repository or organization name. The broker seals the whole object to the public key of the pool task (HPKE, RFC 9180, with X25519), so only that task can open it. The `RunTask` overrides, the task description and CloudTrail show only the presigned URLs (the GET of the config, the PUT of the key, the PUT of the start marker), never a proxy credential.
- **The secrets in a session** stay as today: the vault session credential (one vault, with a TTL) and the OpenCode password of each turn. These are not AWS credentials.
- **The broker rights:** the backend and the worker may run only the agent task family, on the shared cluster and capacity provider, in the agent task subnet, with no public address. They always pass the security group of the agent sessions, and no other group. They never set a `taskRoleArn` or `executionRoleArn` override (the conditions of ADR-081 decision 3). A test of the run-task call of the broker checks the security group and the overrides (decision 13).

### 6. Security of the pool

- **(a) The URL lifetime and the replacement.**
  - A presigned URL ends when the temporary credentials that signed it end. The task-role credentials of a broker last about 6 hours (the start-time probe: 6.0 h left at the start of a task).
  - An SDK can sign with credentials that it refreshes only 5 to 15 minutes before their end. So the broker forces a fresh fetch of its credentials before it signs the config URL of a pool task.
  - The broker signs the URLs of a pool task with an expiry (`X-Amz-Expires`) of **5 hours**. The fresh credentials have about 6 hours left, so the URL ends at its expiry, not earlier.
  - The broker stops and replaces each pool task 4 h 50 min after the signing. This margin of 10 minutes keeps a claim away from a URL that is about to end. If the broker fails to stop the task, the task exits at the expiry by itself (decision 2).
  - This is about 60 times the 5 minutes of an index run (ADR-081). So the config is sealed to the key of the pool task (b): a holder of the URL gets nothing that it can use. The limits of ADR-081 stay too: the broker role's `aws:SourceVpce` deny, the start marker with its 412 alarm, and the delete of the config at the claim. A pool task waits with no tenant data and no credential (c).
  - The replacement costs little: on the floor, a new pool task is ready about 16 s after its start (the start-time probe), once in 5 hours for each pool task.
- **(b) The holders of the URL, the sealed config, and the claim race.**
  - Who can hold the URLs of a pool task: each reader of the `RunTask` record (CloudTrail), of the task description (`DescribeTasks`) or of the task events. These are the admins and the read-only audit role of the agent hosts.
  - The URLs work only through the agent endpoint and the S3 endpoint of the broker's subnets (the broker role's `aws:SourceVpce` deny, decision 4). So a session in the agent task subnet can use a URL that it gets. The URLs work for up to 5 hours.
  - Thus a reader of the config URL must get nothing that it can use. The broker seals the config to the public key of the pool task, so a reader gets only ciphertext. Without the private key, the reader cannot get the proxy credential.
  - Without the proxy credential, the reader cannot use the channel of the session either. Agent Vault adds the channel bearer only to a request that has that credential.
  - **The key of the task is the key that the broker uses.**
    - The PUT URL of the key is in the same overrides. Its `if-none-match` header is signed, so nobody can replace a key that is there, and a PUT without the header fails.
    - The task makes one key PUT, with no retry. It exits with code 3 on each result other than 200 (a 412, a 403, a 5xx or a network error). It also exits with code 3 when the PUT has not succeeded within 2 s of the container start. The task reads that start (`StartedAt` of its container) from the task metadata endpoint, and it compares it with its own clock. A skew of that clock changes the 2 s limit.
    - The 2 s limit includes the boot of the session agent. The session agent is the entrypoint of the container, and the key PUT is its first step. So the boot and the key PUT must take less than 2 s together.
    - The margin is the 5 s of the admission (below) minus the 2 s limit: 3 s. It has two parts. The clock skew of the task must be less than 1 s. ECS must show a stop within 2 s.
    - The release test measures the three conditions: the time from the container start to the key PUT, the clock skew, and the time from an exit to `lastStatus` `STOPPED` (decision 13).
    - So if another workload puts a key first, the task exits with code 3 in less than 2 s. That is well under the 5 s of the admission.
    - The broker sets a row to `ready` only when two things are true. The key object is there. The task still runs at least 5 s after the task `startedAt` of `DescribeTasks`. ECS sets `startedAt` after the container starts, so the margin is at least 3 s.
    - The task "still runs" when `lastStatus` and `desiredStatus` are both `RUNNING`, and the container has no `exitCode`.
    - So a task in the pool put its own key. The broker stores that key in the row and seals only to it.
    - The claim statement takes only a `ready` row. Just before it seals the config, the broker does the same check again. If it fails, the broker deletes the row and takes another pool task.
    - The margin assumes that ECS shows a stop within 2 s. If ECS shows a stop later, the stop event still removes the row and closes the vault of a claimed session (decision 2). The sweep also checks each `claimed` row (decision 2).
  - The broker watches the stop of each pool task. The broker chooses the alarm of a stop with code 3 by the state of the row. In the state `starting` or `ready`, the key PUT failed, was slow, or found a key: the alarm event is `pool_key_failed`, and the broker deletes the row. In the state `claimed`, the start marker was taken: the alarm event is `start_marker_taken`. If a session claimed that task, the broker fails the session and closes its vault. The proxy credential in the config then stops working.
  - A pool task that cannot open its config exits with code 5 (code 4 of ADR-081 has another meaning). The broker raises the alarm event `config_open_failed`, fails the session and closes its vault.
  - Before the claim, the config object does not exist. Each poll of a pool task, and each request of another holder of the URL, gets 404 with no data.
  - At the claim, the broker writes the sealed config object. The pool task reads it within about 1 s, opens it, and puts the start marker with `If-None-Match: *`.
  - If another workload that has the URL puts the start marker first, the pool task gets 412 and exits with code 3. The broker logs the alarm event `start_marker_taken` (as ADR-081), fails the session and closes its vault. The session starts again on a new pool task.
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
- One provider has no priority. An ingest burst can start new m8g.xlarge instances, which the index runs use too. The wait of the index runs on this floor comes from the floor work of ADR-081 (above). This ADR did not measure it.

### 9. The image of the agent tasks

- The agent image (the `agentcore` target of the chat sandbox image today) is 236 MB compressed for arm64. The start-time probe measured a refill of a pool task on the floor in about 16 s with a small image, and 25 s with a 1.5 GB image. On an m8g.large, the image phase is twice as long as on an m8g.xlarge (half the EBS throughput).
- **The target is 120 MB compressed or less.** It moves the refill toward the 16 s of a small image, and it shortens the first pull after each deploy.
- **The gain is small.** With the pool, the image size changes only the refill and the first pull, not the claim. The cost table assumes the refill of a small image: 16 s, measured with a 58 MB image on an m8g.large. The image phase there is about 16 s for each GB, so the 236 MB image of today adds about 3 s to each refill. The replay was not run again for the 236 MB image. An earlier replay gives an indication of the effect, on another basis (a 4 GiB task, and refills of 14 s and 13 s for the two image sizes): the claims that wait went from 18% to 17%, and their mean wait from 62 s to 52 s. These figures are indicative only.
- How: a final stage that copies only what runs (Node, the arm64 binaries of OpenCode and ast-grep, git, ripgrep, curl and the session agent); no npm, no apt lists, no documents; and a check of each tool that no code path uses (for example `gh`).
- The image cut is a separate PR, after the CTO accepts this ADR, with a low priority.

### 10. What goes with the AgentCore delete step

When all sessions run on Nitro, these go:

- The AgentCore runtime, its endpoint and its execution role.
- The separate sandbox VPC, with its DNS Firewall and its endpoints.
- The instance-metadata exception of the ingest egress check (`169.254.169.254`). The check then refuses every metadata endpoint.
- The shim and its blob staging. AgentCore logs the text of each command; a task with no log driver logs nothing.
- The Workspace warm pool.
- The AgentCore branches of the sandbox provider.

### 11. What stays

- Agent Vault and the run vault model: one vault for each run, `unmatchedHosts: deny`, the port rule, and the callback rules.
- The sandbox provider interface (`SandboxProvider`), with a new `nitro` value of `SANDBOX_PROVIDER`.
- The lifecycle sweep, the idle stop, the organization limits, and git as the durable state.
- Self-host: the Docker provider of ADR-049 does not change.

### 12. The migration order

1. The infra (factory): the agent task subnet, its route table, its S3 gateway endpoint and the agent config bucket, its NACL and security group, the Agent Vault endpoint in it, the agent task definition, the pool, and the broker rights.
2. The session agent in the sandbox image, and the `nitro` provider with the channel route.
3. The traps of decision 13, then two independent security audits, before any organization moves.
4. Ingest first (background work), then chat.
5. The AgentCore delete step (decision 10).

### 13. The acceptance tests

In the release test of the hosted runtime, each with its control:

- From a session and from a pool task before its claim: IMDS, the credentials endpoint, the parent instance, a peer task in the same subnet, a task in the index task subnet, Agent Vault's management API, the backend direct, the NAT instance and the internet give nothing. The proxy gives 407 with no credential.
- Through the proxy: a host that no rule names gets 403. A callback port that no rule names gets 403.
- The deployed security groups: the index-run group has no egress except 443 to the S3 prefix list. The agent group has no egress except 14322 to the Agent Vault endpoint and 443 to the S3 prefix list. No group of the agent or index tasks allows 2049.
- The config URL of a pool task gives 404 before the claim. After the claim it gives 404 again. A start marker that is already there gives 412, exit code 3 and the alarm. A `RunTask` with a role override is refused or never made.
- The sealed config: a second reader of the config URL gets an object that does not open with another key, and that holds no proxy credential in clear text. A key that is already there when the pool task starts gives 412, exit code 3 and the alarm `pool_key_failed`, and that task never goes into the pool.
- The key PUT URL: a PUT without the `if-none-match` header is refused, and a second PUT of a key is refused. A key PUT that gives a status other than 200, or that takes more than 2 s, gives exit code 3, and that task never goes into the pool. The broker seals to the key in the pool row. A config that the task cannot open gives exit code 5, the alarm `config_open_failed`, and a closed vault.
- The margin of the admission, each with its control: the time from the container start to the key PUT is under 2 s (control: a delayed boot gives exit code 3). The clock skew of a task is under 1 s (control: a task with a skewed clock). The time from an exit to `lastStatus` `STOPPED` in `DescribeTasks` is under 2 s (control: a task that exits at once).
- The S3 paths: from an agent session, a valid index-run URL (a GET and a PUT) fails. From an index run, a valid pool URL fails. The agent endpoint refuses each bucket except the agent config bucket.
- The sweep: a task with no pool row and no session is stopped. A `starting` row is not stopped before 5 minutes, and is stopped after them. A stopped pool task has no row. A claim never seals to a task that is not `RUNNING`, or that has a container exit code. A trap test holds back the stop event of a task that exited with code 3: no config is sealed to that task. With the stop event lost, the next sweep fails a claimed session on a stopped task and closes its vault. A trap test delays the boot of the session agent past 2 s: the task exits with code 3 and never goes into the pool. A claimed task with no channel poll within 60 s is stopped, and its vault is closed. A pool task with no claim exits at the expiry of its URL.
- The run-task call of the broker always passes the security group of the agent sessions and no other group, in the agent task subnet, with no public address and no role override.
- A pool task whose URL nears its end is replaced.
- Two brokers that claim one pool task at the same time: one wins, the other never uses the task. A second config write to the same object fails.
- The channel route refuses a poll with no bearer token, or with the token of another session.
- A lookup of a test-controlled name reaches the resolver (the accepted path is recorded).
- The channel: a command, a result, an OpenCode request, a poll held for 120 s, and 60 idle minutes, with the round-trip times recorded.

## Cost

The basis:

- The replay of the 26 days above, in 5-minute steps: the sessions at once and the session starts of each step.
- The measured placement, for a task of 1 vCPU and 2 GiB: the m8g.large floor holds 2, and each m8g.xlarge holds 4. The table also gives the 4 GiB size (1 on the floor, 2 on an m8g.xlarge) and 0.5 vCPU (2 and 5).
- us-west-2, on demand, with the Managed Instances fee: m8g.xlarge $0.20106 an hour, m8g.large $0.10054 an hour. An instance above the floor stays 15 minutes after its last need (ADR-081, [ASSUMED 1]).
- With no pool, each start waits for a task start: about 16 s on a free slot and about 46 s on a new instance. With a pool, a claim waits only when the pool is empty. Each claim starts a refill. A refill takes about 16 s on a free slot (the start-time probe). On a new instance, it takes about 46 s: an estimate between the 35 s cold start of the probe with a 58 MB image and its 127 s with a 1.5 GB image. The claims fall at random times in their step (10 runs).
- "Peak" is the busiest day (2026-11-24) for each day of a month.
- No new interface endpoint and no new NAT: the hosted VPC has them. The new S3 gateway endpoint and the agent config bucket cost nothing at this use.

**The shape of this ADR and its options** (USD a month). The first cost column is what the agent tasks add above the floor. No index run fits on the m8g.large floor, so the floor serves only the agent tasks, and the second column adds its cost ($73.39 a month):

| Task size | Pool | Above the floor (expected) | With the floor (expected) | Claims that wait (expected) | With the floor (peak) | Claims that wait (peak) |
| --- | --- | --- | --- | --- | --- | --- |
| AgentCore today | | | 41 | 0% (create p50 2.6 s) | 122 | 0% |
| **1 vCPU, 2 GiB (this ADR)** | **1 (the default)** | 59 | **133** | **18%**, mean wait 52 s | 283 | 18%, mean wait 24 s |
| 1 vCPU, 2 GiB | 2 (fills the floor) | 111 | 184 | 5%, mean wait 33 s | 311 | 3%, mean wait 12 s |
| 0.5 vCPU, 2 GiB | 1 | 55 | 129 | 18%, mean wait 52 s | 258 | 17% |
| 0.5 vCPU, 2 GiB | 2 (fills the floor) | 106 | 180 | 5%, mean wait 33 s | 285 | 3% |
| 0.5 vCPU, 2 GiB | none | 26 | 100 | each start waits 16 to 46 s | 200 | each start |
| 1 vCPU, 4 GiB | 1 | 138 | 212 | 19%, mean wait 60 s | 458 | 20% |
| 1 vCPU, 4 GiB | 2 | 224 | 297 | 6%, mean wait 35 s | 544 | 3% |

The polling adds about $1 a month for each pool task, and the table holds it. The image size changes no cost in this table (decision 9 gives its small gain in wait).

**The other shapes, with a task of 1 vCPU and 4 GiB and no pool** (an earlier size, for comparison; "wait" here: the share of starts that also wait for a new instance):

| Shape | Floor | Expected | Starts that wait | Peak | Starts that wait |
| --- | --- | --- | --- | --- | --- |
| A-large, with each new instance an m8g.large (one provider with both types; ECS selects the type, and the replay cannot model that choice, so this is the other bound) | 0 | 60 | 26% | 282 | 22% |
| A, an m8g.xlarge floor (superseded by decision 5), with no index run on the floor | 0 | 42 | 16% | 239 | 15% |
| A, an m8g.xlarge floor (superseded by decision 5), with one index run always on the floor | 0 | 77 | 20% | 324 | 17% |
| B-xlarge: a floor of its own, one m8g.xlarge | 147 | 189 | 16% | 386 | 15% |
| B-large: a floor of its own, one m8g.large | 73 | 133 | 26% | 355 | 22% |
| B-large ×2: two m8g.large | 147 | 182 | 18% | 358 | 21% |
| B-medium | not possible: ECS refuses a Nitro capacity provider with only m8g.medium | | | | |

- **At today's use, the shape of this ADR costs about 3.2 times AgentCore:** about $133 a month with the floor, against about $41. The agent tasks add about $59 above the floor. With a pool of 2, which fills the floor, the cost is about $184 (4.5 times), and about 5% of the claims wait.
- **A provider of its own was not replayed** at the size of 1 vCPU and 2 GiB with a pool. The only rows of that shape are for a 4 GiB task with no pool (the table above). The CTO selected the shared provider (2026-12-11).
- **The start.** AgentCore creates a session in p50 2.6 s. With a pool of 1, most claims start in about 1 s, and about 1 claim in 5 finds the pool empty and waits, about 50 s on average at the expected use (ingest bursts). With a pool of 2, about 1 claim in 20 waits.
- **With growth:** the AgentCore cost grows with each session-hour. On the shared capacity, each m8g.xlarge holds 4 agent tasks for $0.20 an hour, and a session can use a free slot of an instance that the index runs started. The replay does not count those free slots, so its Nitro numbers are upper bounds.

## Consequences

- No agent session has AWS credentials. The credential path of AgentCore (CTX-1219) goes.
- No session shares a kernel, a process list, a network or a disk with another session or with an index run.
- The agent sessions and the index runs use one platform, one capacity provider and one kind of trap test.
- The separate sandbox VPC, its DNS Firewall and its endpoints go with the AgentCore delete step. The resolver path is accepted for the sessions, as for the index runs.
- With a pool of 1, most sessions start in about 1 s. About 1 claim in 5 waits for a refill, which is slower than AgentCore (p50 2.6 s).
- At today's use, the hosted cost of the agent sandboxes goes from about $41 to about $133 a month (3.2 times) with a pool of 1, the m8g.large floor included.
- The config URL of a pool task lives 5 hours, against the 5 minutes of an index run. So the broker seals the config to a key of the pool task, and the sandbox image needs an HPKE library.
- The backend gets a channel route and a rendezvous of its own. The worker gets the callback rules of the backend.
- The Workspace warm pool goes. A pool of blank tasks replaces it.

## Open points for the build

- **The pool size** for an acceptable wait, from the replay of the build (1 or 2).
- **The rendezvous** of the channel: the table that names the holder of a channel, and the hop between backend and worker tasks.
- **The image cut** (decision 9), in its own PR.

## Rejected options

- **ECS Exec as the command channel.** It needs a task role with the `ssmmessages` rights, so AWS credentials come back into the sandbox, which Nitro otherwise removes.
- **A WebSocket channel.** An upgrade does not pass Agent Vault.
- **Inbound connections from the backend to the task.** The connect-back needs no inbound rule.
- **A separate sandbox VPC with a DNS Firewall.** The CTO reversed it on 2026-12-11. The resolver path is accepted, as for the index runs.
- **A capacity provider of its own** (an m8g.xlarge or m8g.large floor for the agent tasks only). Its cost at the chosen size and pool was not replayed. For a 4 GiB task with no pool, the table above gives its rows. The CTO selected the shared provider (2026-12-11). A `.medium` floor is not possible.
- **EFS for the Workspace storage** (decision 7).
- **A task role for each session.** It needs an IAM role for each organization or session, and only EFS would use it.
- **The Workspace warm pool on Nitro** (decision 2).
- **Staying on AgentCore.** The CTO decided the move on 2026-12-11. At today's use, AgentCore costs less (the cost section).
