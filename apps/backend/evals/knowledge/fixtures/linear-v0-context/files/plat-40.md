---
source: linear
type: issue
id: 0c5e8b2d-4a7f-4e19-9b3c-000000000040
identifier: PLAT-40
title: Replace the shared job queue for webhook delivery
url: https://linear.app/lumen-example/issue/PLAT-40/replace-the-shared-job-queue
state: In Progress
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
parent: null
parentId: null
assignee: null
assigneeId: null
creator: null
creatorId: null
labels: []
labelIds: []
relations: []
createdAt: 2026-08-03T10:00:00.000Z
updatedAt: 2026-10-02T08:30:00.000Z
completedAt: null
canceledAt: null
githubReferences: []
attachments: []
---

# PLAT-40: Replace the shared job queue for webhook delivery

Today each webhook attempt is a job on the shared job queue, next to emails and exports. A backlog of one kind of job delays all others. Build the delivery service with one queue for each customer endpoint, and move the sender onto it in steps.
