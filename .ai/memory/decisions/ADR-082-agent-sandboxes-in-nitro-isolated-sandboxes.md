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

- **Warm** (the instance is up): about 10 s for the placement and the network interface, plus about 2 s for the container start, plus about 8 s for each GB of compressed image. This ADR calls that sum "the start-time fit". The data volume of each instance has 125 MB/s, and each task copies its image through it. The codesearch image (1.5 GB) gives 25.5 s; an image of 58 MB gives 11 s.
- **Cold** (a new instance): about 25 s for the instance, plus the first pull of the image. The codesearch image gives 127 s; the 58 MB image gives 35 s. Each new task definition revision pays the first pull again on each instance.
- **A pool of started tasks** that poll a presigned URL starts its work 0.3 to 1.3 s after the claim.

### The CTO's decisions (2026-12-11)

- The agent sandboxes move from AgentCore to Nitro isolated sandboxes. One reason is cost: the agent sessions and the index runs can then share the instances that are always on.
- No separate VPC. The agent sandboxes run in the hosted VPC, in a task subnet of their own, beside the task subnet of the index runs. The VPC resolver is accepted as a path out, as in ADR-081 decision 3 (CTO decision 1 of 2026-12-06).
- Decision 5: the floor of the capacity provider is the smallest type that can hold work.
- No change to the AgentCore path before the CTO accepts this ADR.

### The probe (2026-12-11, the self-host sandbox account, us-west-2)

The probe copied the hosted shape: one VPC, an instance subnet behind a NAT, an index task subnet and an agent task subnet, each with a NACL that drops all private ranges, and Agent Vault (the production image digest) behind a PrivateLink endpoint service. The endpoint's network interface was inside the agent task subnet. Each task had 1 vCPU and 4 GiB, `ISOLATED_SANDBOX`, no task role, no capability, a non-root user and no log driver.

| Measure | Result |
| --- | --- |
| m8g.medium | ECS refuses the capacity provider: "Managed Instances capacity provider with Nitro Enclaves enabled must specify at least one instance type that supports Nitro Enclaves." |
| m8g.large | registers 6,088 MiB and 2,048 CPU units. One 4 GiB session takes 4,511 MiB, so one session fits. An index run (2 vCPU, 6 GiB) does not fit: ECS refuses the placement before any launch. The sandbox sees 1 vCPU. |
| m8g.xlarge | registers 13,347 MiB and 4,096 CPU units. A session takes 4,511 MiB and an index run 6,611 MiB. So it holds 2 sessions, or 1 index run and 1 session, or 2 index runs. |
| Inside a session | 1 vCPU, 4.2 GiB, 20 GB of disk |
| A full clone of a large public repository through Agent Vault, then a grep and a read of each file | 145 s for the clone (3.1 GB on disk). Memory in use peaked at 529 MiB (5-second samples). |
| The channel through Agent Vault (decision 3) | echo p50 5 ms, p90 8 ms; a command 14 ms; an OpenCode request p50 4 to 6 ms; a 1 MiB file write 44 ms, a read 26 ms. A poll held for 120 s passes Agent Vault and the load balancer. CHANNEL-IDLE |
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
- **The size** is a setting: 1 vCPU and 4 GiB. A session uses 2.15 GB on average on AgentCore, and the probe's large clone stayed below 1 GiB in use.
- **The task ends with its session.** It never serves a second session.

### 2. A pool of blank, started tasks

A session starts on a task that is already up, so that it does not wait for the start of a task (gortex ruling, 2026-12-11):

- A pool task holds no tenant data and no vault credential until its claim. It polls its config URL once a second.
- One session claims it once, through its presigned config URL, as in ADR-081: the broker writes the config object, the task reads it, puts a single-use start marker, and the broker deletes the config.
- **The claim is atomic.** A pool task is a row in Postgres. A broker (a backend or worker task) claims it in one statement that only one broker can win (`delete … where id = (select … for update skip locked)`, as the Workspace pool claims a session today). The broker then writes the config object with `If-None-Match: *`, so a second write to the same object fails. A broker that loses the row or the write never uses that task: it takes another pool task, or it starts its session as a new task.
- It ends with its session. It never goes back to the pool.
- **The pool size** is a deploy setting. The default is 1, on the shared floor. A pool of 2 is information only (the cost section).
- A pool task whose config URL nears its end is stopped and replaced (decision 6).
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

- **The agent task subnet** is a new subnet of the hosted VPC, beside the task subnet of the index runs, in the zone of the NAT instance. Its route table is the same as the one of the index task subnet: S3 through a gateway endpoint (the config bucket only), and `0.0.0.0/0` to the NAT instance, which does not admit the subnet.
- **Agent Vault through PrivateLink**, as today: the interface endpoint of the Agent Vault endpoint service has its network interface inside the agent task subnet. So the NACL needs no exception, and nothing in the subnet reaches the management API (14321).
- **The task security group** has no inbound rule. Its egress is the Agent Vault endpoint on 14322 and 443 to the S3 prefix list. Nothing else.
- **The NACL** of the subnet drops all private and shared ranges in both directions (the list of ADR-081 decision 3), then allows the rest. A NACL does not act between two addresses of one subnet, so the security group keeps one session from another (as ADR-081, amended 2026-12-07).
- **IMDS and the ECS endpoints:** with no task role, the credentials endpoint gives 404, and IMDS gives nothing. The task metadata endpoint gives the cluster and the task ARN. This is accepted, as in ADR-081.
- **The VPC resolver** stays reachable. A session can look up public names and the private names of the hosted VPC. This is accepted under CTO decision 1 of 2026-12-06, as in ADR-081 decision 3. The NACL and the security group refuse each connection to a private address.
- **The instances** run in the app subnet of the NAT zone, as the index instances do. They reach ECS through the NAT instance, and ECR through the existing endpoints. No new interface endpoint is necessary.

### 5. Credentials and the config handoff

- **No task role.** Nothing in a session needs AWS: git and the model go through Agent Vault, and the config comes through a presigned URL. The execution role only pulls the sandbox image. The task has no log driver.
- **The config object** holds the proxy URL with the session credential, the CA of the proxy, the address of the channel route and a random session id. It holds no repository or organization name. The `RunTask` overrides, the task description and CloudTrail show only the presigned GET URL of the config object, never a proxy credential.
- **The secrets in a session** stay as today: the vault session credential (one vault, with a TTL) and the OpenCode password of each turn. These are not AWS credentials.
- **The broker rights:** the backend and the worker may run only the agent task family, on the shared cluster and capacity provider, in the agent task subnet, with no public address. They never set a `taskRoleArn` or `executionRoleArn` override (the conditions of ADR-081 decision 3).

### 6. Security of the pool

- **(a) The URL lifetime and the replacement.**
  - The config URL of a pool task lives **15 minutes**, against 5 minutes for an index run (ADR-081). The broker stops and replaces a pool task 2 minutes before its URL ends: about 4.6 replacements an hour for each pool task.
  - A presigned URL ends when the credentials that signed it end. So the broker signs only with role credentials that have at least 20 minutes left, and it refreshes them first if they do not.
  - Why 15 minutes: on the one-slot floor, the new pool task can start only after the old one stops. Each replacement leaves the pool empty for about 14 s (a warm start of the agent image), once in each cycle of the URL lifetime minus 2 minutes: 1.8% of the time at 15 minutes, 2.9% at 10 minutes, 7.8% at 5 minutes. 15 minutes keeps that cost below 2%.
- **(b) The claim race.**
  - Before the claim, the config object does not exist. Each poll of a pool task, and each request of another holder of the URL, gets 404 with no data.
  - At the claim, the broker writes the config object. The pool task reads it within about 1 s and puts the start marker with `If-None-Match: *`.
  - If another workload that has the URL puts the start marker first, the pool task gets 412 and exits with code 3. The broker logs the alarm event `start_marker_taken` (as ADR-081), fails the session and closes its vault, so the proxy credential in the config stops working. The session starts again on a new pool task.
  - A workload that only reads the config, and puts no marker, holds the proxy credential of that session until the session ends and its vault closes. It can use the credential only through the Agent Vault endpoint, which only the agent task subnet reaches, and only for the rules of that vault.
  - Who can hold the URL: the same readers as in ADR-081 (the admins, through the `RunTask` record and the task description). The URL works only through the S3 endpoints of the VPC (the broker role's `aws:SourceVpce` deny), for 15 minutes.
- **(c) What a pool task reaches before its claim.** The same as an index run, with one stated exception.
  - The same: no task role, the same NACL rules (all private ranges dropped), and no inbound rule.
  - The exception: a pool task uses the security group of the agent sessions, which allows egress to the Agent Vault endpoint on 14322 and 443 to the S3 prefix list. An awsvpc task cannot change its security group, and the session needs the endpoint after its claim.
  - The limit of the exception: before its claim, a pool task runs only our image, with no tenant code and no credential. Agent Vault answers 407 to a request with no credential and to one with a wrong credential (the probe).
  - The index runs keep a separate security group, which has no 14322 rule: its only egress is 443 to the S3 prefix list.
- **(d) The cost of the polling.** One GET a second is 3,600 GETs an hour for each pool task. At $0.0004 for each 1,000 GETs (404s count), this is $0.0014 an hour, about $1.05 a month for each pool task.

### 7. Storage: the task disk, and git as the durable state

- The checkout is on the 20 GiB ephemeral disk of the task. AgentCore gives 9.8 GB, so the 6 GB repository cap stays and can grow later.
- Git stays the durable state: a push before each stop, as today. Uncommitted files are lost at a stop, as today.
- **No EFS.** No security group and no NACL rule of the agent or index tasks allows port 2049.
  - The evidence (the probe): the sandbox mounts EFS through the task's own network interface, and with the mount open, the code in the container reaches the NFS port of the mount target too. Without EFS IAM authorization, that code could then read each access point of the file system. IAM authorization needs a task role, so AWS credentials in the sandbox.
  - ADR-061 rejected a shared EFS for the same reason. A clone takes p50 5.5 s, so EFS would save little.

### 8. Capacity: the index provider, shared

- The agent tasks run on the Managed Instances capacity provider of ADR-081 decision 6. By CTO decision 5, its floor is the smallest type that can hold work: one m8g.large, which holds one task of 4 GiB but no index run. The pool task holds that slot. The index runs and the sessions above the pool use m8g.xlarge instances (2 sessions, or 1 index run and 1 session). The types and the count stay settings of the deploy.
- The isolation is the same as between two index runs: a VM for each task. Each kind of task keeps its own subnet, NACL and security group.
- One provider has no priority. An ingest burst can start new instances, and an index run can then wait for one. The ADR-081 limit of about 5% of runs that wait applies to the sum.

### 9. The image of the agent tasks

- The agent image (the `agentcore` target of the chat sandbox image today) is 236 MB compressed for arm64. By the start-time fit, it starts in about 14 s warm and about 46 s cold.
- **The target is 120 MB compressed or less.** That gives about 13 s warm and about 40 s cold, and a shorter first pull after each deploy.
- **The gain is small.** With the pool, the image size changes only the refill and the first pull, not the claim. In the replay with a pool of 1, the claims that wait go from 18% to 17%, and their mean wait from 62 s to 52 s.
- How: a final stage that copies only what runs (Node, the arm64 binaries of OpenCode and ast-grep, git, ripgrep, curl and the session agent); no npm, no apt lists, no documents; and a check of each tool that no code path uses (for example `gh`).
- The image cut is a separate PR, after the CTO accepts this ADR, with a low priority.

### 10. What goes with the AgentCore delete step

When all sessions run on Nitro: the AgentCore runtime, its endpoint and its execution role; the separate sandbox VPC with its DNS Firewall and its endpoints; the instance-metadata exception of the ingest egress check (`169.254.169.254`), which then refuses every metadata endpoint; the shim and its blob staging (AgentCore logs the text of each command; a task with no log driver logs nothing); the Workspace warm pool; and the AgentCore branches of the sandbox provider.

### 11. What stays

- Agent Vault and the run vault model: one vault for each run, `unmatchedHosts: deny`, the port rule, and the callback rules.
- The sandbox provider interface (`SandboxProvider`), with a new `nitro` value of `SANDBOX_PROVIDER`.
- The lifecycle sweep, the idle stop, the organization limits, and git as the durable state.
- Self-host: the Docker provider of ADR-049 does not change.

### 12. The migration order

1. The infra (factory): the agent task subnet, its NACL and security group, the Agent Vault endpoint in it, the agent task definition, the pool, and the broker rights.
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
- A pool task whose URL nears its end is replaced.
- Two brokers that claim one pool task at the same time: one wins, the other never uses the task. A second config write to the same object fails.
- The channel route refuses a poll with no bearer token, or with the token of another session.
- A lookup of a test-controlled name reaches the resolver (the accepted path is recorded).
- The channel: a command, a result, an OpenCode request, a poll held for 120 s, and 60 idle minutes, with the round-trip times recorded.

## Cost

The basis:

- The replay of the 26 days above, in 5-minute steps: the sessions at once and the session starts of each step.
- The measured placement: an m8g.large holds 1 session; an m8g.xlarge holds 2.
- us-west-2, on demand, with the Managed Instances fee: m8g.xlarge $0.20106 an hour, m8g.large $0.10054 an hour. An instance above the floor stays 15 minutes after its last need (ADR-081, [ASSUMED 1]).
- With no pool, each start waits for a task start: about 14 s on a free slot and about 46 s on a new instance. With a pool, a claim waits only when the pool is empty. Each claim starts a refill, which takes about 14 s on a free slot and about 46 s on a new instance. The claims fall at random times in their step (10 runs).
- "Peak" is the busiest day (2026-11-24) for each day of a month.
- No new endpoint and no new NAT: the hosted VPC has them.

**The shape of this ADR (A-large) and its pool options** (USD a month; ADR-081 pays the floor):

| Shape | Expected | Claims that wait (expected) | Peak | Claims that wait (peak) |
| --- | --- | --- | --- | --- |
| AgentCore today | 41 | 0% (create p50 2.6 s) | 122 | 0% |
| A-large, no pool | 77 | each start waits 14 to 46 s | 324 | each start |
| **A-large, pool of 1 (the default)** | **138** | **18%**, mean wait 62 s | 385 | 18%, mean wait 23 s |
| A-large, pool of 2 (information) | 224 | 5%, mean wait 36 s | 471 | 3%, mean wait 11 s |

The polling adds about $1 a month for each pool task, and the table holds it. The 120 MB image changes no cost in this table (decision 9 gives its small gain in wait).

**The other shapes, with no pool** ("wait" here: the share of starts that also wait for a new instance):

| Shape | Floor | Expected | Starts that wait | Peak | Starts that wait |
| --- | --- | --- | --- | --- | --- |
| A-large, with each new instance an m8g.large (one provider with both types; ECS selects the type, and the replay cannot model that choice, so this is the other bound) | 0 | 60 | 26% | 282 | 22% |
| A, an m8g.xlarge floor (superseded by decision 5), with no index run on the floor | 0 | 42 | 16% | 239 | 15% |
| A, an m8g.xlarge floor (superseded by decision 5), with one index run always on the floor | 0 | 77 | 20% | 324 | 17% |
| B-xlarge: a floor of its own, one m8g.xlarge | 147 | 189 | 16% | 386 | 15% |
| B-large: a floor of its own, one m8g.large | 73 | 133 | 26% | 355 | 22% |
| B-large ×2: two m8g.large | 147 | 182 | 18% | 358 | 21% |
| B-medium | not possible: ECS refuses a Nitro capacity provider with only m8g.medium | | | | |

- **At today's use, the default shape costs about 3.4 times AgentCore:** about $138 a month, against about $41. With no pool, it costs about $77. The pool task holds the one slot of the floor all the time, so each active session uses an m8g.xlarge. With a pool of 2, it costs about $224 a month, and about 5% of the claims wait.
- **A is still the cheapest Nitro shape.** Each B shape pays a floor of its own and costs more at the same or a worse wait.
- **The start.** AgentCore creates a session in p50 2.6 s. With a pool of 1, most claims start in about 1 s, and about 1 claim in 5 finds the pool empty and waits, about a minute on average at the expected use (ingest bursts). With a pool of 2, about 1 claim in 20 waits.
- **With growth:** the AgentCore cost grows with each session-hour. On the shared capacity, each m8g.xlarge holds 2 sessions for $0.20 an hour, and a session can use a free slot of an instance that the index runs started. The replay does not count those free slots, so its Nitro numbers are upper bounds.

## Consequences

- No agent session has AWS credentials. The credential path of AgentCore (CTX-1219) goes.
- No session shares a kernel, a process list, a network or a disk with another session or with an index run.
- The agent sessions and the index runs use one platform, one capacity provider and one kind of trap test.
- The separate sandbox VPC, its DNS Firewall and its endpoints go with the AgentCore delete step. The resolver path is accepted for the sessions, as for the index runs.
- With a pool of 1, most sessions start in about 1 s. About 1 claim in 5 waits for a refill, which is slower than AgentCore (p50 2.6 s).
- At today's use, the hosted cost of the agent sandboxes goes from about $41 to about $138 a month (3.4 times).
- The config URL of a pool task lives 15 minutes, three times the 5 minutes of an index run.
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
- **A capacity provider of its own** (an m8g.xlarge or m8g.large floor). It costs more at the same or a worse wait. A `.medium` floor is not possible.
- **EFS for the Workspace storage** (decision 7).
- **A task role for each session.** It needs an IAM role for each organization or session, and only EFS would use it.
- **The Workspace warm pool on Nitro** (decision 2).
- **Staying on AgentCore.** The CTO decided the move on 2026-12-11. At today's use, AgentCore costs less (the cost section).
