---
"@ctxpipe/aws-cdk": patch
---

improvement: Knowledge from before Workspaces needs the format upgrade and the re-ingestion. The new knowledge store reads only the Workspace repository, and this release removes the old knowledge stack that served this knowledge from the database. The Upgrades card of each Workspace now shows the count of knowledge files that are not in the repository. When the new knowledge store serves such a Workspace, the MCP knowledge tools give a notice with the same count and action. After the deploy, merge the format upgrade of each such Workspace, then start its re-ingestion. See "Knowledge from before Workspaces needs the re-ingestion" on the self-hosting upgrades page.
