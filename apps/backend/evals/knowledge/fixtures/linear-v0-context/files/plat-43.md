---
source: linear
type: issue
id: 0c5e8b2d-4a7f-4e19-9b3c-000000000043
identifier: PLAT-43
title: Move the dead-letter table to the delivery service database
url: https://linear.app/lumen-example/issue/PLAT-43/move-the-dead-letter-table
state: In Progress
priority: Medium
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
labels: []
labelIds: []
relations: []
createdAt: 2026-08-07T09:30:00.000Z
updatedAt: 2026-09-12T10:10:00.000Z
completedAt: null
canceledAt: null
githubReferences: []
attachments: []
---

# PLAT-43: Move the dead-letter table to the delivery service database

Events that use all their attempts go to the dead-letter table. It is in the main database now. Move it to the database of the delivery service, and keep the replay button of the dashboard working.
