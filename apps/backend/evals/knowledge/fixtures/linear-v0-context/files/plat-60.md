---
source: linear
type: issue
id: 0c5e8b2d-4a7f-4e19-9b3c-000000000060
identifier: PLAT-60
title: Delivery logs keep the request body for 30 days
url: https://linear.app/lumen-example/issue/PLAT-60/delivery-logs-keep-the-request-body
state: Done
priority: Medium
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
labels: []
labelIds: []
relations: []
createdAt: 2026-08-20T10:00:00.000Z
updatedAt: 2026-09-30T11:00:00.000Z
completedAt: 2026-09-30T11:00:00.000Z
canceledAt: null
githubReferences: []
attachments: []
---

# PLAT-60: Delivery logs keep the request body for 30 days

The delivery log keeps the body of each attempt for 30 days, then deletes it. The status code and the times stay for one year. This replaces the old rule of 14 days.
