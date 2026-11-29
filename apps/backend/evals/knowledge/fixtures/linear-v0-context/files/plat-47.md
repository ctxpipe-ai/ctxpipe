---
source: linear
type: issue
id: 0c5e8b2d-4a7f-4e19-9b3c-000000000047
identifier: PLAT-47
title: Merchant endpoint returned 503 for six hours and the queue backed up
url: https://linear.app/lumen-example/issue/PLAT-47/merchant-endpoint-returned-503
state: Done
priority: Urgent
team: Platform
teamKey: PLAT
teamId: 5d1f0c2a-8b3e-4f6a-9c71-0e2b4a6d8f10
project: null
projectId: null
milestone: null
milestoneId: null
cycle: null
cycleId: null
parent: null
parentId: null
assignee: null
assigneeId: null
creator: null
creatorId: null
labels:
  - retry-storm
  - customer-reported
labelIds:
  - 9e2b7d41-6c0a-4f38-a5d2-1b7f3e9c4a30
  - 2c8f5a17-9d3e-4b61-8e04-6a1d9b3f7c40
relations: []
createdAt: 2026-07-21T03:15:00.000Z
updatedAt: 2026-08-02T09:00:00.000Z
completedAt: 2026-08-02T09:00:00.000Z
canceledAt: null
githubReferences: []
attachments: []
---

# PLAT-47: Merchant endpoint returned 503 for six hours and the queue backed up

One merchant endpoint answered 503 from 03:00 to 09:00 UTC. The sender kept resending its events, and the attempts of all other customers waited behind them for up to 40 minutes. We paused the endpoint by hand.
