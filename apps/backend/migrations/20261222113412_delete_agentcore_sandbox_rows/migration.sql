-- The AgentCore sandbox provider is removed (CTX-2094, ADR-082 decision 10),
-- so no code can reach the session of an `agentcore` row. Delete those rows,
-- with the rows of the Workspace warm pool (kind `pool`), which only AgentCore
-- used. The next turn of such a conversation starts a new nitro session from
-- git. The sweep of the release before this one pushes the commits of an idle
-- session and deletes its row after 5 minutes, so we expect no rows. AgentCore
-- ends each session by itself: after 15 idle minutes, and after 8 hours at
-- most. A second run or an empty table deletes nothing.
DELETE FROM "workspace_sandbox_instances" WHERE "provider" = 'agentcore' OR "kind" = 'pool';
