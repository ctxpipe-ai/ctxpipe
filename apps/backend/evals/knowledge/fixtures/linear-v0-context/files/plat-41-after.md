---
source: linear
type: issue
id: 0c5e8b2d-4a7f-4e19-9b3c-000000000041
identifier: PLAT-41
title: Cap concurrent deliveries for each endpoint
url: https://linear.app/lumen-example/issue/PLAT-41/cap-concurrent-deliveries
state: In Review
priority: High
team: Platform
teamKey: PLAT
teamId: 5d1f0c2a-8b3e-4f6a-9c71-0e2b4a6d8f10
project: Webhook delivery v2
projectId: 7a4c9e13-2f5b-4d80-b6a1-3c8e5f7a9b20
milestone: null
milestoneId: null
cycle: null
cycleId: null
parent: PLAT-40
parentId: 0c5e8b2d-4a7f-4e19-9b3c-000000000040
assignee: null
assigneeId: null
creator: null
creatorId: null
labels:
  - retry-storm
labelIds:
  - 9e2b7d41-6c0a-4f38-a5d2-1b7f3e9c4a30
relations: []
createdAt: 2026-08-05T11:00:00.000Z
updatedAt: 2026-10-20T12:45:00.000Z
completedAt: null
canceledAt: null
githubReferences: []
attachments: []
---

# PLAT-41: Cap concurrent deliveries for each endpoint

An endpoint that fails slowly holds many open attempts at once. Limit the attempts in flight for each endpoint to 4.

## Comments

### 2026-10-20T12:45:00.000Z · person-0007

The limit is now 2 attempts in flight, not 4: the load test on staging showed that 4 still let one bad endpoint fill the worker pool.
